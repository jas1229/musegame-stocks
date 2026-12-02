// Four-symbol EMA-tilt exposure ladder, long only.
//
// Why this shape: on the dev window, 1-minute bars of tokenized stocks are
// almost all noise — the 1-minute return standard deviation runs 1.4-9.4 bps,
// while a full-size round trip costs roughly 42 bps once fees, slippage and
// pool impact are counted. Trying to time entries and exits at full size
// therefore has no dependable edge. The only edge that survives is the
// upward drift of simply being long, plus a slow trend tilt that lightens a
// symbol when its trend turns down. Every active-trading baseline shipped
// in the kit loses $31-$65 on the dev window by churning; buy-and-hold
// makes +$1.96. This bot keeps buy-and-hold's cheap core and adds a cheap
// tilt on top:
//
//   * Split deployment: each of the four symbols is assigned a $250 slot
//     (25% of the $1,000 start), bought in two $125 slices on the first two
//     tradeable bars. The book is fully long from the start, and because
//     fees are proportional to notional, splitting the entry costs nothing
//     extra compared with a single buy.
//   * Trend tilt per symbol: EMA(30) against EMA(120) of the symbol's
//     closes, with a 10 bps hysteresis band so the tilt does not flip on
//     noise. While the fast EMA is above the slow one, the symbol's target
//     is its full $250 slot; while below, the target is half the slot
//     ($125).
//   * Laddered moves: the bot walks toward the target in $50 rungs, at
//     most one order per symbol and two orders per bar, so a tilt flip
//     sheds its $125 in two or three cheap steps instead of one full-size
//     sale. Price drift alone also pushes the holding toward or away from
//     the target, so the same rungs trim run-ups and buy dips a little.
//   * It never shorts, never uses leverage, never holds more than its slot
//     per symbol, and never lets a position pass the 50% weight cap.
//
// Fully deterministic: float64 EMAs computed from closes only, processed in
// universe order, with no clock, no randomness, no network access, no file
// reads and no environment reads.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** EMA spans, in bars (30 min vs 2 h). */
const FAST_SPAN = 30;
const SLOW_SPAN = 120;
/** Target share of a symbol's slot, in percent, tilt up / tilt down. */
const HIGH_PCT = 100;
const LOW_PCT = 50;
/** The tilt only flips once the EMA gap clears this many bps. */
const HYST_BPS = 10;
/** One ladder rung, in quote units (USDC, 6 decimals). */
const RUNG_QUOTE = 50_000_000n; // $50.00
/** A buy rung only starts with at least this much cash available. */
const BUY_CASH_MIN_QUOTE = 100_000_000n; // $100.00
/** Orders per reply at most (ladder phase; the deploy phase sends 4). */
const MAX_LADDER_ORDERS_PER_BAR = 2;
/** Slippage cap per order, in bps past the latest close. */
const SLIP_LIMIT_BPS = 500;

const fastK = 2 / (FAST_SPAN + 1);
const slowK = 2 / (SLOW_SPAN + 1);

interface SymbolState {
  /** Fast / slow EMA of the symbol's raw closes; null until the first ladder bar. */
  fast: number | null;
  slow: number | null;
  /** Tilt state: true means the target is the full slot, false means half the slot. */
  high: boolean;
  /** Quote still to deploy for this symbol (the $250 slot, in two slices). */
  deployLeft: bigint;
}

const stateBySymbol = new Map<string, SymbolState>();

/** Raw quantity (at the symbol's qty_scale) worth `valueQuote` at `closeRaw`,
 *  rounded up so the order is worth at least that much. */
function quantityForValue(state: BarsState, symbol: string, valueQuote: bigint, closeRaw: bigint): bigint {
  const asset = state.symbols.get(symbol)!;
  const top = valueQuote * 10n ** BigInt(asset.qty_scale + asset.price_scale);
  const bottom = closeRaw * 10n ** BigInt(state.hello.capital.quote_scale);
  const qty = (top + bottom - 1n) / bottom;
  return qty < 1n ? 1n : qty;
}

await runBars({
  onHello(state) {
    const slot = BigInt(state.hello.capital.quote_units) / 4n;
    for (const { symbol } of state.hello.symbols) {
      stateBySymbol.set(symbol, { fast: null, slow: null, high: true, deployLeft: slot });
    }
  },

  onBatch(state, batch) {
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const slot = BigInt(state.hello.capital.quote_units) / 4n;
    const dcaSlice = slot / 2n;
    const fresh = new Set(batch.bars.map((bar) => bar.symbol));

    // Deploy phase: buy each symbol's slot in two slices on the first two
    // bars it appears on. No ladder trades until a symbol is fully deployed.
    const deploying = [...stateBySymbol.values()].some((s) => s.deployLeft > 0n);
    if (deploying && !state.warmingUp) {
      const orders: OrderInput[] = [];
      let cash = state.cash;
      for (const { symbol } of state.hello.symbols) {
        const s = stateBySymbol.get(symbol)!;
        if (s.deployLeft <= 0n || !fresh.has(symbol)) continue;
        let spend = dcaSlice < s.deployLeft ? dcaSlice : s.deployLeft;
        if (spend > cash) spend = cash;
        if (spend < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP_LIMIT_BPS });
        s.deployLeft -= spend;
        cash -= spend;
      }
      return orders;
    }

    // Ladder phase, per symbol with a fresh bar.
    const orders: OrderInput[] = [];
    let cash = state.cash;
    for (const bar of batch.bars) {
      if (orders.length >= MAX_LADDER_ORDERS_PER_BAR) break;
      const symbol = bar.symbol;
      const s = stateBySymbol.get(symbol);
      if (s === undefined || s.deployLeft > 0n) continue;
      const closeRaw = BigInt(bar.c);
      const close = Number(closeRaw);
      s.fast = s.fast === null ? close : fastK * close + (1 - fastK) * s.fast;
      s.slow = s.slow === null ? close : slowK * close + (1 - slowK) * s.slow;
      if (state.warmingUp) continue;

      const gapBps = ((s.fast - s.slow) / s.slow) * 10_000;
      if (gapBps > HYST_BPS) s.high = true;
      else if (gapBps < -HYST_BPS) s.high = false;

      const target = (slot * BigInt(s.high ? HIGH_PCT : LOW_PCT)) / 100n;
      const held = state.positions.get(symbol);
      const heldQty = held?.qty ?? 0n;
      const heldValue = state.value(symbol, heldQty);
      if (heldQty === 0n) continue;

      if (heldValue < target - RUNG_QUOTE) {
        // One rung up: a single $50 buy, only when enough cash is on hand.
        if (cash < BUY_CASH_MIN_QUOTE) continue;
        let spend = RUNG_QUOTE < cash ? RUNG_QUOTE : cash;
        const room = state.weightRoom(symbol);
        if (spend > room) spend = room;
        if (spend < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIP_LIMIT_BPS });
        cash -= spend;
      } else if (heldValue > target + RUNG_QUOTE) {
        // One rung down: sell about $50 at the latest close.
        let qty = quantityForValue(state, symbol, RUNG_QUOTE, closeRaw);
        if (qty >= heldQty) qty = heldQty; // selling everything always clears the minimum
        if (qty < heldQty && state.value(symbol, qty) < minNotional) continue;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_LIMIT_BPS });
      }
    }
    return orders;
  },
});
