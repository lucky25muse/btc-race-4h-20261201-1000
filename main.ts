// BTC scalp race bot: trend capture plus trade-count pacing.
//
// Two legs share one long-only position:
// - Trend leg: buy a 25-bar Donchian breakout while price is above a rising
//   EMA(50) and 30-bar momentum is at least +20 bps. Size is 850 USDC when
//   momentum is at least +40 bps, else 400. Exit on a 120 bps trailing stop
//   from the peak close, a -50 bps stop, or after 400 bars. A stop exit
//   cools trend entries down for 20 bars.
// - Pacing leg: the race bar needs at least 20 filled trades. A pace target
//   (2 fills by bar 25, then one more every 8 bars, capped at 22) drives
//   small 110-120 USDC trades: while flat, an EMA(5) reclaim buys a filler
//   that exits at +30 bps, -20 bps, or 6 bars; while a trend position is
//   held, a 120 USDC partial sell near a 5-bar high followed by a rebuy on
//   a 6 bps dip (or after 7 bars) keeps trend exposure while adding fills.
//
// Tuned against the dev window's local grade: the filler take-profit now
// clears the ~26 bps round-trip cost instead of sitting below it, its stop
// is tighter so pacing trades bleed less, and the trend leg is sized up
// because the baseline used only ~1.3% of the 25% drawdown budget.
//
// Prices are read as float64 ratios of the integer closes, which is
// deterministic run to run. No clock, no randomness, no environment reads.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MAX_SLIPPAGE_BPS = 80;
const USDC = 1_000_000n;
const MIN_NOTIONAL = 100n * USDC;

const EMA_SPAN = 50;
const DON_N = 25;
const MOM_MIN_BPS = 20;
const TREND_SIZE_STRONG = 850n * USDC;
const TREND_SIZE_WEAK = 400n * USDC;
const TRAIL_BPS = 120;
const TREND_STOP_BPS = 50;
const TREND_MAX_HOLD = 400;
const COOLDOWN_BARS = 20;

const FILLER_SIZE = 110n * USDC;
const FILLER_TP_BPS = 30;
const FILLER_STOP_BPS = 20;
const FILLER_MAX_HOLD = 6;

const CHURN_WORTH = 120n * USDC;
const CHURN_GAP = 12;
const CHURN_DIP_BPS = 6;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
  prev: number | null;
}

function emaStep(e: Ema, close: number): void {
  e.prev = e.value;
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const ema50: Ema = { span: EMA_SPAN, warm: [], value: null, prev: null };
const ema5: Ema = { span: 5, warm: [], value: null, prev: null };
const ema50Hist: number[] = [];
const closes: number[] = [];

type Leg = 'trend' | 'filler' | null;
let leg: Leg = null;
let peak = 0;
let entrySeq = -1;
let prevQty = 0n;
let fills = 0;
let lastFillSeq = -99;
let coolUntil = -1;
let churnState: 'none' | 'sell_sent' | 'sold' = 'none';
let churnSellClose = 0;
let churnSellSeq = -99;
let churnClientId = '';

function paceNeed(seq: number): number {
  if (seq < 25) return 0;
  return Math.min(22, Math.floor((seq - 25) / 8) + 2);
}

function qtyForWorth(state: BarsState, worthQuote: bigint, closeRaw: bigint): bigint {
  const sym = state.symbols.get(SYMBOL)!;
  const scale = 10n ** BigInt(sym.price_scale + sym.qty_scale);
  return (worthQuote * scale) / (USDC * closeRaw);
}

await runBars({
  onBatch(state, batch) {
    const seq = state.seq - state.warmupBars;
    // Count our own fills and track the churn sell.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.client_id === churnClientId) churnState = 'none';
        continue;
      }
      if (!f.client_id.startsWith('_')) {
        fills += 1;
        lastFillSeq = seq;
      }
      if (f.client_id === churnClientId) churnState = 'sold';
    }
    let bar = null;
    for (const b of batch.bars) {
      if (b.symbol !== SYMBOL) continue;
      bar = b;
      const c = Number(b.c);
      closes.push(c);
      emaStep(ema50, c);
      emaStep(ema5, c);
      if (ema50.value !== null) ema50Hist.push(ema50.value);
    }
    const held = state.positions.get(SYMBOL);
    const qty = held?.qty ?? 0n;
    if (prevQty === 0n && qty > 0n) entrySeq = seq;
    prevQty = qty;
    if (bar === null || state.warmingUp) return [];
    const i = closes.length - 1;
    if (i < EMA_SPAN + 31) return [];
    const close = closes[i];
    const need = paceNeed(seq);

    if (held !== undefined && qty > 0n) {
      const value = state.value(SYMBOL, qty);
      const retBps = held.cost > 0n ? Number(((value - held.cost) * 10_000n) / held.cost) : 0;
      const hold = seq - entrySeq;
      if (leg === null) leg = held.cost >= 200n * USDC ? 'trend' : 'filler';
      if (leg === 'trend') {
        if (close > peak) peak = close;
        if (close <= peak * (1 - TRAIL_BPS / 10_000)) {
          coolUntil = seq + COOLDOWN_BARS;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
        if (retBps <= -TREND_STOP_BPS) {
          coolUntil = seq + COOLDOWN_BARS;
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
        if (hold >= TREND_MAX_HOLD) {
          return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
        if (churnState === 'sold') {
          const dip = close <= churnSellClose * (1 - CHURN_DIP_BPS / 10_000);
          const late = seq - churnSellSeq >= (fills < need - 3 ? 4 : 7);
          if (dip || late) {
            const amt = state.cash < CHURN_WORTH ? state.cash : CHURN_WORTH;
            if (amt >= MIN_NOTIONAL) {
              churnState = 'none';
              return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
            }
          }
          return [];
        }
        const behind = fills < need - 3;
        const gap = seq - lastFillSeq;
        if (fills < need && gap >= (behind ? 6 : CHURN_GAP) && value > 280n * USDC) {
          let hi5 = 0;
          for (let j = i - 5; j < i; j += 1) if (closes[j] > hi5) hi5 = closes[j];
          if (behind || close >= hi5 || gap >= CHURN_GAP + 6) {
            const sellQty = qtyForWorth(state, CHURN_WORTH, BigInt(bar.c));
            if (sellQty > 0n && sellQty < qty) {
              churnState = 'sell_sent';
              churnSellClose = close;
              churnSellSeq = seq;
              churnClientId = `churn-${seq}`;
              return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: churnClientId } satisfies SellInput];
            }
          }
        }
        return [];
      }
      // Filler leg.
      if (retBps >= FILLER_TP_BPS || retBps <= -FILLER_STOP_BPS || hold >= FILLER_MAX_HOLD) {
        return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      return [];
    }

    // Flat.
    leg = null;
    churnState = 'none';
    let hi = 0;
    for (let j = i - DON_N; j < i; j += 1) if (closes[j] > hi) hi = closes[j];
    const emaNow = ema50.value;
    const ema10Ago = ema50Hist.length > 10 ? ema50Hist[ema50Hist.length - 11] : null;
    const rising = emaNow !== null && ema10Ago !== null && emaNow > ema10Ago;
    const momBps = (close / closes[i - 30] - 1) * 10_000;
    if (close > hi && emaNow !== null && close > emaNow && rising && momBps >= MOM_MIN_BPS && seq > coolUntil) {
      const size = momBps >= 40 ? TREND_SIZE_STRONG : TREND_SIZE_WEAK;
      const amt = state.cash < size ? state.cash : size;
      if (amt >= MIN_NOTIONAL) {
        leg = 'trend';
        peak = close;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
    }
    if (fills < need) {
      const cross = ema5.value !== null && ema5.prev !== null && close > ema5.value && closes[i - 1] <= ema5.prev;
      if (cross || seq >= 200) {
        const amt = state.cash < FILLER_SIZE ? state.cash : FILLER_SIZE;
        if (amt >= MIN_NOTIONAL) {
          leg = 'filler';
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
        }
      }
    }
    return [];
  },
});
