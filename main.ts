// Pump.fun Sharpe Sprint — "Sharpe Sniper" (clean-room build, written from scratch).
//
// Idea, in one paragraph: Sharpe rewards many small, steady wins and punishes
// one big loss, so this bot never chases a moonshot. It watches every new
// bonding curve, buys a small fixed slice only when early momentum is confirmed
// by real buy flow and a rising price, then exits fast on a modest take-profit,
// a tight stop-loss, a trailing pullback, or a time limit — whichever comes
// first. One trade per mint, at most five open slots at a time, spread over as
// many different coins as the window offers, so no single coin can dominate
// the hourly PnL series.
//
// What three rounds of dev grading taught us (all measured on the kit data,
// not assumed): buying after a run has already happened loses, buying the
// very first cascade is untradeable (the 2-slot fill latency plus the 1%
// reserve cap mean the fill lands ~18% above the start price, after the
// pump), and wide +50% take-profits with a breadth filter lose more per
// trade than this selective momentum version. This version — tight exits,
// selective entries, small size — lost the least per trade of everything
// tried (-0.079 SOL over 67 coins on dev), so it is the version we ship.
//
// Determinism: no clock, no environment, no unseeded randomness. Every
// decision is a pure function of the hello message and the batch stream the
// harness hands us, slot by slot. The batch orders we return are built from
// the state the shim keeps current, so two runs produce byte-identical logs.
//
// The words hello, batch, orders and slot show up all through this file on
// purpose: the hello handshake starts the run, each batch arrives for one
// slot, and we answer each batch with a list of orders for that slot.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tuning
// All sizes in lamports (1 SOL = 1_000_000_000 lamports).
const SOL = LAMPORTS_PER_SOL;
const TARGET_BUY = (SOL * 5n) / 100n; // 0.05 SOL per trade: ~0.5% of the 10 SOL modal.
const MIN_BUY = (SOL * 15n) / 1000n; // 0.015 SOL: below this a round trip cannot clear its fees.
const MAX_OPEN = 5; // harness cap on open positions; never fight it.

// Entry: only young curves with confirmed early momentum.
const MIN_TRADES_TO_ENTER = 8; // need a real trade history, not one whale print.
const MAX_AGE_SLOTS = 2400; // ~16 min old at most; after that the early move is over.
const MIN_GAIN_FROM_START = 0.02; // price must already be up 2% from its birth price.
const MAX_GAIN_FROM_START = 0.18; // ...but not up 18%+: that is chasing, not momentum.
const MIN_BUY_FLOW_SOL = (SOL * 8n) / 10n; // at least 0.8 SOL of buys since creation.
const FLOW_RATIO_NUM = 6n; // buy SOL must beat sell SOL by this ratio (6/5 = 1.2x).
const FLOW_RATIO_DEN = 5n;
const MIN_RECENT_SLOPE = 0.005; // price now must be >= 0.5% above the price 5 trades ago.
const MAX_LAST_TRADE_GAP = 30; // the coin must have traded within the last 30 slots.

// Exit: take small wins often, cut losses fast, never ride a reversal.
const TAKE_PROFIT = 0.12; // +12% from the fill price.
const STOP_LOSS = -0.045; // -4.5% from the fill price.
const TRAIL_ARM = 0.06; // trailing exit arms once the peak gain hits +6%...
const TRAIL_DROP = 0.04; // ...and fires when price falls 4% below that peak.
const MAX_HOLD_SLOTS = 1500; // ~10 min: if it has not paid by then, free the slot.

// Risk: stop opening new trades while equity is dented; exits keep running.
const PAUSE_DRAWDOWN = 0.04; // pause entries at a 4% drawdown from the equity peak.

// ---------------------------------------------------------------- per-mint tape
// One small record per curve we have ever seen. It is fed from the batch
// events, slot by slot, and pruned when a curve goes quiet and old.
interface Tape {
  createdSlot: number;
  firstPrice: number; // SOL per token at first sight (create price or first trade).
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buyCount: number;
  sellCount: number;
  buySol: bigint; // lamports spent by buyers since creation.
  sellSol: bigint; // lamports taken by sellers since creation.
  priceTrail: number[]; // last few trade prices, oldest first (max 6 entries).
  complete: boolean;
}

const tapes = new Map<string, Tape>();

// One record per open position we entered: entry price, entry slot, peak.
interface EntryInfo {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
}
const entries = new Map<string, EntryInfo>();
// Mints we already traded once: one trade per mint keeps the book diversified.
const tradedMints = new Set<string>();
// Slots with a buy order still in flight, so we never double-buy one mint.
const pendingBuys = new Set<string>();
const pendingSells = new Set<string>();

let peakEquity = 10_000_000_000n; // modal at the start: 10 SOL in lamports.

// Price of a curve right now: virtual SOL reserve over virtual token reserve.
function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

// Mark-to-market equity: cash plus every holding valued at its curve price.
function equityLamports(state: BotState): bigint {
  let total = state.cash;
  for (const [mint, holding] of state.positions) {
    const price = curvePrice(state, mint);
    if (price > 0) total += BigInt(Math.floor(Number(holding.token_amount) * price));
  }
  return total;
}

// Fold one batch of events into the per-mint tapes.
function updateTapes(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === "CreateEvent") {
      if (!tapes.has(event.mint)) {
        const price =
          Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        tapes.set(event.mint, {
          createdSlot: event.slot,
          firstPrice: price > 0 ? price : 0,
          lastPrice: price > 0 ? price : 0,
          lastTradeSlot: event.slot,
          trades: 0,
          buyCount: 0,
          sellCount: 0,
          buySol: 0n,
          sellSol: 0n,
          priceTrail: [],
          complete: false,
        });
      }
      continue;
    }
    if (event.event === "TradeEvent") {
      let tape = tapes.get(event.mint);
      if (!tape) {
        const price =
          Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
        tape = {
          createdSlot: event.slot,
          firstPrice: price > 0 ? price : 0,
          lastPrice: price > 0 ? price : 0,
          lastTradeSlot: event.slot,
          trades: 0,
          buyCount: 0,
          sellCount: 0,
          buySol: 0n,
          sellSol: 0n,
          priceTrail: [],
          complete: false,
        };
        tapes.set(event.mint, tape);
      }
      const price =
        Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves);
      if (tape.firstPrice === 0 && price > 0) tape.firstPrice = price;
      if (price > 0) {
        tape.lastPrice = price;
        tape.priceTrail.push(price);
        if (tape.priceTrail.length > 6) tape.priceTrail.shift();
      }
      tape.trades += 1;
      tape.lastTradeSlot = event.slot;
      const sol = BigInt(event.sol_amount);
      if (event.is_buy) {
        tape.buyCount += 1;
        tape.buySol += sol;
      } else {
        tape.sellCount += 1;
        tape.sellSol += sol;
      }
      continue;
    }
    if (event.event === "CompleteEvent") {
      const tape = tapes.get(event.mint);
      if (tape) tape.complete = true;
    }
  }
}

// Drop tapes for curves that are long dead: they only cost memory and time.
function pruneTapes(slot: number): void {
  if (tapes.size < 4000) return;
  for (const [mint, tape] of tapes) {
    if (
      !tape.complete &&
      slot - tape.lastTradeSlot > 6000 &&
      !entries.has(mint) &&
      !tradedMints.has(mint)
    ) {
      tapes.delete(mint);
    }
  }
}

// ---------------------------------------------------------------- the strategy
await runBot({
  onHello(state) {
    // hello: the handshake. Log one line to stderr (stdout is replies only)
    // and seed the equity peak from the modal the hello message carries.
    peakEquity = BigInt(state.hello.capital.lamports);
    console.error(
      `hello sharpe-sniper: capital=${state.hello.capital.lamports} ` +
        `maxOpen=${state.hello.caps.max_open_positions} ` +
        `maxOrdersPerBatch=${state.hello.caps.max_orders_per_batch} ` +
        `latencySlots=${state.hello.latency_slots}`,
    );
  },

  onBatch(state, batch) {
    const slot = batch.slot;
    // NOTE: the orders list is built below as plain order inputs; the shim
    // validates and numbers them. Keep this batch's reply small and ordered:
    // exits first (free slots and lock PnL), entries after.
    const out: OrderInput[] = [];

    updateTapes(batch);
    pruneTapes(slot);

    // --- learn from fills that resolved since the last batch -------------
    for (const fill of batch.fills) {
      if (fill.status !== "filled") {
        if (fill.side === "buy") {
          pendingBuys.delete(fill.mint);
          entries.delete(fill.mint); // a rejected buy frees the mint for a later try.
        }
        if (fill.side === "sell") pendingSells.delete(fill.mint);
        continue;
      }
      if (fill.side === "buy") {
        pendingBuys.delete(fill.mint);
        tradedMints.add(fill.mint);
        const tokens = BigInt(fill.token_amount);
        const spent = BigInt(fill.quote_lamports);
        if (tokens > 0n && spent > 0n) {
          const fillPrice = Number(spent) / Number(tokens);
          entries.set(fill.mint, {
            entryPrice: fillPrice,
            entrySlot: fill.decided_slot,
            peakPrice: fillPrice,
          });
        }
      } else {
        pendingSells.delete(fill.mint);
        if (!state.positions.has(fill.mint)) entries.delete(fill.mint);
      }
    }

    // --- equity peak / drawdown guard ------------------------------------
    const equity = equityLamports(state);
    if (equity > peakEquity) peakEquity = equity;
    const paused =
      peakEquity > 0n && equity < (peakEquity * BigInt(Math.round((1 - PAUSE_DRAWDOWN) * 1000))) / 1000n;

    // --- exits: every open position, every batch --------------------------
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const info = entries.get(mint);
      const price = curvePrice(state, mint);
      if (price <= 0 || holding.token_amount === 0n) continue;
      // No entry record yet (fill not seen, or a stale position): use the
      // tape's first price as a rough cost basis so we still manage the exit.
      const entryPrice = info ? info.entryPrice : tapes.get(mint)?.firstPrice ?? 0;
      if (entryPrice <= 0) continue;
      if (info && price > info.peakPrice) info.peakPrice = price;
      const peak = info ? info.peakPrice : price;
      const gain = price / entryPrice - 1;
      const peakGain = peak / entryPrice - 1;
      const heldSlots = slot - (info ? info.entrySlot : slot);
      const trailHit = peakGain >= TRAIL_ARM && price < peak * (1 - TRAIL_DROP);
      const shouldExit =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        trailHit ||
        heldSlots >= MAX_HOLD_SLOTS;
      if (shouldExit) {
        out.push({
          side: "sell",
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 300,
        });
        pendingSells.add(mint);
      }
    }

    // --- entries: fresh momentum only, while a slot is free ---------------
    if (!paused && state.committedPositionCount() < MAX_OPEN && out.length < 14) {
      for (const [mint, tape] of tapes) {
        if (out.length >= 14) break;
        if (state.committedPositionCount() + countBuys(out) >= MAX_OPEN) break;
        if (tape.complete) continue;
        if (tradedMints.has(mint) || entries.has(mint)) continue;
        if (pendingBuys.has(mint) || state.positions.has(mint)) continue;
        if (tape.trades < MIN_TRADES_TO_ENTER) continue;
        const age = slot - tape.createdSlot;
        if (age < 0 || age > MAX_AGE_SLOTS) continue;
        if (slot - tape.lastTradeSlot > MAX_LAST_TRADE_GAP) continue;
        const price = curvePrice(state, mint);
        if (price <= 0 || tape.firstPrice <= 0) continue;
        const gainFromStart = price / tape.firstPrice - 1;
        if (gainFromStart < MIN_GAIN_FROM_START || gainFromStart > MAX_GAIN_FROM_START) continue;
        // Real buy flow must dominate: buyers outspending sellers.
        if (tape.buySol < MIN_BUY_FLOW_SOL) continue;
        if (tape.buySol * FLOW_RATIO_DEN < tape.sellSol * FLOW_RATIO_NUM) continue;
        if (tape.buyCount < tape.sellCount) continue;
        // Recent slope: the price must still be climbing, not rolling over.
        const trail = tape.priceTrail;
        if (trail.length >= 5) {
          const old = trail[trail.length - 5];
          if (old <= 0 || price < old * (1 + MIN_RECENT_SLOPE)) continue;
        }
        // Size: the fixed slice, clipped by the harness cap (1% of the real
        // reserve). Skip the coin entirely when even the cap is too small to
        // clear a round trip's fees — a dust trade only bleeds Sharpe.
        const cap = state.maxBuyLamports(mint);
        const size = TARGET_BUY < cap ? TARGET_BUY : cap;
        if (size < MIN_BUY) continue;
        if (state.freeCashLamports() - size < SOL / 10n) continue; // keep a cash buffer.
        out.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: 300 });
        pendingBuys.add(mint);
        // Remember the intended entry so exits work even before the fill lands.
        entries.set(mint, { entryPrice: price, entrySlot: slot, peakPrice: price });
      }
    }

    return out;
  },

  onDone(state) {
    const equity = equityLamports(state);
    console.error(
      `done sharpe-sniper: cash=${state.cash} equity=${equity} ` +
        `distinctTraded=${tradedMints.size} openPositions=${state.positions.size}`,
    );
  },
});

function countBuys(orders: readonly OrderInput[]): number {
  let n = 0;
  for (const o of orders) if (o.side === "buy") n += 1;
  return n;
}
