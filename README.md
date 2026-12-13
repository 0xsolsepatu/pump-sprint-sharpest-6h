# Pump.fun Paper Sprint: Sharpest 6h Trader Wins

![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/0xsolsepatu/pump-sprint-sharpest-6h/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/0xsolsepatu/pump-sprint-sharpest-6h/reward.svg)

Bounty: https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe

A paper-money trading bot for the make.fun pump.fun replay. The house harness
replays recorded pump.fun bonding-curve data and simulates every fill; this
bot starts with 10 SOL of paper money, holds no wallet or key, opens no
network connection, and trades nothing for real.

## Strategy

Confirmed early momentum with hard risk exits:

- **Entry confirmation, not launch sniping.** A coin is bought only after it
  shows many distinct buyers, recent buy volume dominating sell volume, a
  price already lifted off its launch level, and positive short-horizon
  momentum -- while its real SOL reserve is still in a modest window.
- **Conservative sizing.** Each paper buy is a fraction of the harness size
  cap for that curve, clamped to a small lamport range. At most five
  positions are open at once, normally one attempt per coin, with a cap on
  total buys across the run.
- **Hard exits.** Fixed take-profit, fixed stop-loss, a trailing give-back
  rule once a position has run, a maximum holding time, an inactivity exit,
  a reserve-collapse exit, and a flow-reversal exit.
- **Portfolio kill switch.** New buys stop if estimated equity falls below a
  floor set far above the competition's 50% drawdown guardrail.
- **Guardrail pacing.** If distinct coins traded fall behind a steady pace,
  entry confirmation relaxes so the 20-coin round-trip bar stays reachable.

## Layout

- `main.ts` -- entrypoint the grader runs (`node /bot/main.ts`).
- `strategy.ts` -- the whole strategy, written from scratch for this bounty.
- `vendor/makefun-bot.ts` -- the kit SDK shim, vendored byte for byte.
- `tests/strategy.test.ts` -- deterministic unit tests on synthetic batches.

## Determinism

No clock, no environment, no randomness: every decision is a pure function
of the harness batches, with mint-string tie-breaking, so repeated grading
executions produce identical action logs.

## License

MIT. See `LICENSE`.
