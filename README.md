# Pump.fun 6H Paper Sprint (Dec 15) — Selective Trend Rider

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ardanfthllh/pump-paper-sprint-dec15/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/ardanfthllh/pump-paper-sprint-dec15/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
on make.fun: 10 SOL of paper capital replayed over a 6-hour Pump.fun window,
ranked by net PnL, with guardrails of a ≥0.01 SOL round trip on ≥20 coins
and ≤50% maximum drawdown. Paper money only; no real funds are traded.

## Strategy

Trend rider, not scalper. A round trip pays roughly 1.25% in curve fees on
each side plus a fixed transaction fee per order, so churning small moves
bleeds. This bot trades rarely and deliberately:

- **Enter** 0.05–0.16 SOL (scaled by signal quality, capped at 92% of the
  1%-of-real-reserve order limit) only on a pullback inside an uptrend:
  8–60 SOL of real reserve, price up at least 25% over a ~30-minute
  lookback but dipping over the last ~6 minutes, still well off its
  lookback high, with broad recent participation and no capitulation.
  Chasing the vertical leg itself is buying someone else's exit, so it is
  never an entry. At most one buy per batch (the best-scoring candidate),
  at most 4 open positions, a cooldown between buys, and a coin is never
  re-entered.
- **Exit** with a −10% hard stop, a trailing stop that arms at +14% (wider
  once a coin has doubled, so moons can run), a momentum-flip exit for
  losing positions, and time stops for anything that goes sideways.
- **Guardrail probes:** if the distinct-coin round-trip pace falls behind
  the 20-coin bar for the 6-hour window, a small 0.016 SOL probe buys a
  liquid, actively traded coin under relaxed filters.

The bot is fully deterministic (no clock, no randomness, no network) and
uses only the vendored make.fun SDK shim in `vendor/makefun-bot.ts`.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the TypeScript types)
and speaks the `agent-fun/replay/v2` protocol over stdin/stdout: a `hello`
line, one `batch` of events per slot, and one reply of `orders` per batch.
