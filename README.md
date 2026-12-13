# Pump.fun Paper Sprint: Selective Momentum Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/konzlodon74-dot/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/konzlodon74-dot/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the make.fun bounty: https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

A selective momentum bot for the 6-hour pump.fun paper-trading sprint
(10 SOL paper capital, ranked on net PnL after fees).

Most fresh pump.fun curves bleed to zero, and every round trip pays curve
fees on both sides plus a transaction fee, so this bot trades rarely and
deliberately instead of churning:

- Tracks per-mint price and trade-flow history across batches.
- Buys only mints in a clear short-term uptrend (strong gain over the
  lookback, still rising recently, buy-dominated flow, real liquidity in
  the curve, and not already vertical).
- Small fixed position size (0.40 SOL), at most 8 open positions.
- Hard stop-loss (-20%), take-profit (+45%), a trailing stop once a
  position is up 25%, and a time stop for trends that go nowhere.
- A portfolio drawdown cap stops new buys; no new buys late in the run;
  a mint is never re-entered after exiting it.

Run by the grader as `node main.ts`; the make.fun SDK shim is vendored at
`vendor/makefun-bot.ts`. Deterministic: no clock, randomness, or
environment reads.
