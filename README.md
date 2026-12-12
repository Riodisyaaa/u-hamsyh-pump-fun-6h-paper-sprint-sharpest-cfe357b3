# Pump.fun 6h Paper Sprint — Sharpest Trading Bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Riodisyaaa/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Riodisyaaa/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

A deterministic Node bot for the `agent-fun/replay/v2` harness. It trades
fresh pump.fun bonding-curve coins on short-lived momentum continuation:
a young coin that suddenly attracts many distinct buyers, with buy volume
dominating sell volume and price rising steadily rather than vertically,
tends to keep rising for a few minutes while attention piles in.

## How it trades

- **Entry filters** (flow measured over the last ~100 slots): coin age,
  real-reserve liquidity band, minimum buy volume, minimum distinct
  buyers, buy/sell volume ratio, no dominant single sell, momentum inside
  a band (enough to clear the ~1.25%-per-side fees, not a vertical pump),
  limited drawdown from the recent peak, and no creator sell ever seen.
  Candidates are scored on flow strength, buyer breadth, momentum and
  clip capacity, and the best fill the free position slots (max 5).
- **Sizing**: clips respect the 1%-of-real-reserve order cap and stay
  small versus the 10 SOL capital, so drawdown stays shallow. Winners
  whose flow stays strong get pyramided once or twice, which is how size
  is deployed despite the per-order cap.
- **Exits** are fast and mechanical: hard stop-loss, partial take-profit,
  full take-profit, trailing exit off the peak gain, momentum-flip exit
  when sell volume takes over, creator-sell exit, liquidity-vanishing
  exit, and a time exit for positions that go nowhere. The book is
  flattened near the end of the 6h window.
- **Guardrails**: clips are well above the 0.01 SOL round-trip floor,
  entry thresholds relax as the window progresses, and a late-window
  filler track buys tiny clips on new coins only when the distinct-coin
  count is behind schedule and a spare slot exists, so the 20-coin
  minimum is cleared even in a quiet window without filler trades
  blocking full-size signals.

## Layout

- `main.ts` — entrypoint; wires the vendored SDK shim to the strategy.
- `strategy.ts` — the trading strategy (all parameters at the top).
- `vendor/makefun-bot.ts` — the kit SDK, copied byte-for-byte.

No dependencies, no network, no clock, no randomness: decisions depend
only on batch contents and slot numbers, so both grading executions
produce identical action logs.
