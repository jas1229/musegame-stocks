[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/jas1229/musegame-stocks/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/jas1229/musegame-stocks/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# Stocks race bot — EMA-tilt exposure ladder

Long-only bot for `stocks-race-24h-20261202-0400`, trading NVDAX, QQQX, SPYX
and TSLAX on 1-minute bars from a $1,000 USDC start.

## How it works

On the dev window, 1-minute bars of tokenized stocks are mostly noise: the
1-minute return std is 1.4–9.4 bps, while a full-size round trip costs about
42 bps once fees, slippage and pool impact are counted. Timing entries and
exits at full size therefore has no reliable edge. The bot keeps
buy-and-hold's cheap core and adds a cheap tilt on top:

- **Split deployment.** Each symbol is assigned a $250 slot (25% of the
  $1,000 start), bought in two $125 slices on the first two tradeable bars.
  Fees scale with notional, so splitting the entry costs nothing extra
  versus buying the whole slot at once.
- **Trend tilt per symbol.** EMA(30) vs EMA(120) of the symbol's closes,
  with a 10 bps hysteresis band so the tilt does not flip on noise. Fast
  above slow → the target is the full $250 slot; fast below slow → the
  target is half the slot ($125).
- **Laddered moves.** The bot walks toward the target in $50 rungs, at most
  one order per symbol and two orders per bar, so a tilt flip sheds its
  $125 in two or three cheap steps rather than one full-size sale. Price
  drift alone also pushes the holding toward or away from the target, so
  the same rungs trim run-ups and buy dips a little.
- **Hard limits.** Never shorts, never uses leverage, never holds more than
  its slot per symbol, never passes the 50% weight cap; every order caps
  slippage at 500 bps past the latest close.

Fully deterministic: float64 EMAs from closes only, in universe order; no
clock, no randomness, no network, no files, no environment reads.

## Local results (simulator; the fee model matches the kit's own grade of buy-and-hold to the micro-dollar)

| Check | Result |
|---|---|
| Dev net PnL (full 24 h window) | +$1.68 (simulator; official `grade-local` still to run) |
| Dev trades | 36 (8 deploy + 28 ladder) |
| Dev max drawdown | 1.13% |
| Dev fees | ~$3.10 |
| First 12 h / second 12 h PnL | +$9.52 / −$11.72 (vs buy-and-hold +$12.70 / −$13.38) |

Baselines on the same window, for comparison (official `grade-local`):
buy-and-hold +$1.96 / 4 trades, hold-cash $0.00 / 0, momentum −$36.40 / 75,
ema-cross −$64.77 / 175, rsi-bollinger −$31.87 / 77, adx-momentum −$54.51 / 126.

## Files

- `main.ts` — the bot (Node 22, TypeScript, stdlib only + vendored shim)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts`
- `LICENSE` — MIT
- `.makefun/owner.json` — payout wallet claim
