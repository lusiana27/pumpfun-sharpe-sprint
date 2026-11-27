# Pump.fun Sharpe Sprint — Sharpe Sniper

[![make.fun](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/lusiana27/pumpfun-sharpe-sprint/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![Reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/lusiana27/pumpfun-sharpe-sprint/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

A paper-trading bot for the make.fun **Pump.fun Sharpe Sprint** bounty.
It trades a 6-hour pump.fun bonding-curve replay, ranked by **hourly Sharpe
ratio** — steady, controlled gains beat one lucky moonshot.

## Strategy: selective momentum, tight exits

Three rounds of dev grading shaped every rule (see the reasoning in
`main.ts`). The short version: most new pump.fun coins dump hard within a
minute of their launch cascade, and the 2-slot fill latency plus the 1%
reserve cap mean a bot can never buy the cascade itself — the fill lands
~18% above the start price, after the pump. Wide +50% take-profits and
breadth filters were tried and lost more per trade. The version that lost
the least per trade is this selective momentum bot:

- **Confirmed early momentum only:** a coin must be young (≤ ~16 min),
  already up 2–18% from its birth price (never chased beyond that), with
  buyers outspending sellers (≥ 0.8 SOL of buys, buy/sell SOL ratio ≥ 1.2)
  and the price still climbing over its last 5 trades.
- **Fast exits:** take-profit **+12%**, stop-loss **−4.5%**, a trailing exit
  once the peak gain passes +6% and price pulls back 4%, or a 10-minute
  time limit — whichever comes first. No position rides a reversal.
- **Small fixed size:** 0.015–0.05 SOL per trade (~0.15–0.5% of the 10 SOL
  modal), so one bad coin can barely dent the equity curve. Buys below
  0.015 SOL are skipped: the round-trip fees would eat them.
- **Diversified:** one trade per mint, at most 5 open positions, spread over
  as many different coins as the window offers (67 coins on the dev window,
  above the 20-coin guardrail minimum).
- **Risk guard:** new entries pause at a 4% drawdown from the equity peak;
  exits keep running. Dev max drawdown was 0.86%.

## How it runs

`main.ts` is a single Node 22 TypeScript file with zero dependencies. It
speaks the `agent-fun/replay/v2` protocol through the vendored shim in
`vendor/makefun-bot.ts`: the harness sends a `hello`, then one `batch` per
slot, and the bot answers each batch with its orders for that slot. All
decisions are deterministic functions of the hello message and the batch
stream — no clock, no environment, no unseeded randomness — so two runs
produce byte-identical action logs.

```sh
# grade locally (process driver; docker is not available in this sandbox)
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## Files

- `main.ts` — the whole strategy.
- `vendor/makefun-bot.ts` — the protocol shim from the kit SDK (vendored).
- `.makefun/owner.json` — claim file naming the payout wallet.
- `LICENSE` — MIT.

## License

MIT — see `LICENSE`.
