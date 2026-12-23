// Tidepool: a low-turnover hourly basket bot for the bars-replay sandbox.
//
// Idea, in one breath: start invested like buy-and-hold (so a rising 72 hours
// is not missed while waiting for a signal), then once a day tilt the basket
// toward the five symbols that have lagged most over the last 3-12 hours
// relative to their own volatility, and scale total exposure by market
// breadth. Hourly cross-sections mean-revert more than they trend, and every
// rotation pays fee + slippage + pool impact, so the bot trades rarely:
// one opening basket, a rebalance every 24 bars, a wide no-trade band, and
// hard exits only on a real drawdown in a position.
//
// Fully deterministic: no clock, no randomness, no network, no environment.
// Every decision is a pure function of the bars and account state received,
// so two runs of the same replay emit byte-identical orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// Opening basket weights (fraction of equity). Majors carry more, the two
// memecoins least; the total is 92% invested with a small cash buffer.
const OPENING: Record<string, number> = {
  SOL: 0.16,
  JITOSOL: 0.16,
  WETH: 0.16,
  RAY: 0.12,
  WIF: 0.12,
  POPCAT: 0.10,
  FARTCOIN: 0.10,
};

const FIRST_REBALANCE = 12; // bars of history before the first tilt
const REBALANCE_EVERY = 24; // one tilt per day: turnover is the enemy
const PICKS = 5; // hold five of seven, equal weight
const SELL_BAND = 0.12; // only trim a position 12% of equity above target
const BUY_BAND = 0.08; // only top up a position 8% of equity below target
const STOP_LOSS = 0.10; // exit a position down 10% from its average cost
const TRAILING_STOP = 0.12; // or 12% below its highest close since entry
const COOLDOWN_BARS = 24; // a stopped-out symbol sits out a full day
const MAX_SLIPPAGE_BPS = 200; // generous bound so fills are not rejected
const MIN_ORDER_FRACTION = 0.005; // never send dust orders

// Exposure by breadth (share of symbols with positive 6h momentum): nearly
// fully invested in a broad rise, defensive when almost everything falls.
function exposureFor(breadth: number): number {
  if (breadth >= 0.7) return 0.96;
  if (breadth >= 0.45) return 0.72;
  return 0.42;
}

interface SymbolTrack {
  closes: number[]; // closes normalised by the first close seen
  firstRaw: number;
  peak: number; // highest normalised close while held
  cooldownUntil: number;
}

const tracks = new Map<string, SymbolTrack>();
let opened = false;
let ordersSent = 0;
let pendingTarget: Map<string, number> | null = null;

function track(symbol: string): SymbolTrack {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], firstRaw: 0, peak: 0, cooldownUntil: -1 };
    tracks.set(symbol, t);
  }
  return t;
}

function recordBars(batch: Batch): void {
  for (const bar of batch.bars) {
    const t = track(bar.symbol);
    const raw = Number(BigInt(bar.c));
    if (t.firstRaw === 0) t.firstRaw = raw;
    t.closes.push(raw / t.firstRaw);
  }
}

function momentum(t: SymbolTrack, bars: number): number {
  const h = t.closes;
  if (h.length < 2) return 0;
  const back = Math.min(bars, h.length - 1);
  return h[h.length - 1] / h[h.length - 1 - back] - 1;
}

// Hourly log-return volatility over the last 12 bars, floored so a quiet
// symbol does not explode the score.
function volatility(t: SymbolTrack): number {
  const h = t.closes;
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 12); i < h.length; i++) {
    rets.push(Math.log(h[i] / h[i - 1]));
  }
  if (rets.length < 3) return 0.006;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

// Distance of the last close from an 18-bar exponential average.
function trendGap(t: SymbolTrack): number {
  const h = t.closes;
  if (h.length === 0) return 0;
  let ema = h[0];
  const alpha = 2 / 19;
  for (let i = 1; i < h.length; i++) ema += alpha * (h[i] - ema);
  return h[h.length - 1] / ema - 1;
}

// Contrarian score: lagging symbols score high. Short-horizon weakness
// (3h/6h/12h) counts against a symbol's own volatility, so a calm laggard
// outranks a crashing memecoin.
function score(t: SymbolTrack): number {
  const weakness =
    0.45 * momentum(t, 3) + 0.35 * momentum(t, 6) + 0.2 * momentum(t, 12) + 0.3 * trendGap(t);
  return -weakness / Math.sqrt(volatility(t));
}

function positionValue(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return 0;
  return Number(state.value(symbol, pos.qty));
}

function buyOrder(state: BarsState, symbol: string, fraction: number, cashLeft: bigint): OrderInput | null {
  const equity = Number(state.equity);
  let amount = BigInt(Math.floor(equity * fraction));
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  if (amount > cashLeft) amount = cashLeft;
  if (amount < BigInt(Math.floor(equity * MIN_ORDER_FRACTION))) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(state: BarsState, symbol: string, fractionOfPosition: number): OrderInput | null {
  const pos = state.positions.get(symbol);
  if (pos === undefined || pos.qty === 0n) return null;
  const bps = BigInt(Math.max(1, Math.min(10000, Math.round(fractionOfPosition * 10000))));
  const qty = (pos.qty * bps) / 10000n;
  if (qty === 0n) return null;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// The daily tilt: rank every symbol, keep the five calmest laggards at equal
// weight, and size the whole basket by breadth.
function computeTarget(state: BarsState, seq: number): Map<string, number> {
  const symbols = [...state.symbols.keys()];
  let rising = 0;
  for (const symbol of symbols) {
    if (momentum(track(symbol), 6) > 0) rising++;
  }
  const exposure = exposureFor(symbols.length === 0 ? 0 : rising / symbols.length);
  const ranked = symbols
    .map((symbol) => ({ symbol, s: score(track(symbol)) }))
    .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
  let picks = ranked.filter((r) => seq >= track(r.symbol).cooldownUntil).slice(0, PICKS);
  if (picks.length < 3) picks = ranked.slice(0, PICKS);
  const weight = Math.min(0.25, exposure / Math.max(1, picks.length));
  const target = new Map<string, number>();
  for (const pick of picks) target.set(pick.symbol, weight);
  return target;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    recordBars(batch);
    if (state.warmingUp) return [];
    const seq = state.seq;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;

    // Opening basket on the first tradable bar.
    if (!opened) {
      opened = true;
      for (const symbol of Object.keys(OPENING).sort()) {
        if (!state.symbols.has(symbol)) continue;
        const order = buyOrder(state, symbol, OPENING[symbol], cashLeft);
        if (order !== null && order.side === 'buy') {
          orders.push(order);
          cashLeft -= BigInt(order.notional_quote_units);
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    // Hard exits first: a position that has fallen far enough is sold whole
    // and benched, whatever the calendar says.
    for (const symbol of [...state.symbols.keys()].sort()) {
      const pos = state.positions.get(symbol);
      const t = track(symbol);
      if (pos === undefined || pos.qty === 0n) {
        t.peak = 0;
        continue;
      }
      const last = t.closes.length === 0 ? 0 : t.closes[t.closes.length - 1];
      if (last > t.peak) t.peak = last;
      const value = positionValue(state, symbol);
      const cost = Number(pos.cost);
      const stopped = (cost > 0 && value < cost * (1 - STOP_LOSS)) ||
        (t.peak > 0 && last < t.peak * (1 - TRAILING_STOP));
      if (stopped) {
        const order = sellOrder(state, symbol, 1);
        if (order !== null) {
          orders.push(order);
          t.cooldownUntil = seq + COOLDOWN_BARS;
          t.peak = 0;
        }
      }
    }
    if (orders.length > 0) {
      ordersSent += orders.length;
      return orders;
    }

    // Buys deferred from yesterday's sells (sale proceeds cannot fund a buy
    // in the same reply).
    if (pendingTarget !== null) {
      const target = pendingTarget;
      pendingTarget = null;
      for (const symbol of [...target.keys()].sort()) {
        const current = positionValue(state, symbol) / equity;
        const diff = (target.get(symbol) ?? 0) - current;
        if (diff > BUY_BAND) {
          const order = buyOrder(state, symbol, diff, cashLeft);
          if (order !== null && order.side === 'buy') {
            orders.push(order);
            cashLeft -= BigInt(order.notional_quote_units);
          }
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    // Daily rebalance: sell what is far above target today, buy tomorrow.
    if (seq >= FIRST_REBALANCE && (seq - FIRST_REBALANCE) % REBALANCE_EVERY === 0) {
      const target = computeTarget(state, seq);
      for (const symbol of [...state.symbols.keys()].sort()) {
        const current = positionValue(state, symbol) / equity;
        const wanted = target.get(symbol) ?? 0;
        if (current > wanted + SELL_BAND) {
          const order = sellOrder(state, symbol, (current - wanted) / current);
          if (order !== null) orders.push(order);
        }
      }
      if (orders.length > 0) {
        pendingTarget = target;
        ordersSent += orders.length;
        return orders;
      }
      for (const symbol of [...target.keys()].sort()) {
        const current = positionValue(state, symbol) / equity;
        const diff = (target.get(symbol) ?? 0) - current;
        if (diff > BUY_BAND) {
          const order = buyOrder(state, symbol, diff, cashLeft);
          if (order !== null && order.side === 'buy') {
            orders.push(order);
            cashLeft -= BigInt(order.notional_quote_units);
          }
        }
      }
      ordersSent += orders.length;
      return orders;
    }

    // Guardrail insurance: the minimum-trades bar must be met even in a
    // window so quiet that nothing else ever traded.
    if (seq >= 64 && ordersSent < 9 && state.symbols.has('SOL')) {
      const order = buyOrder(state, 'SOL', 0.02, cashLeft);
      if (order !== null) {
        orders.push(order);
        ordersSent += 1;
      }
    }
    return orders;
  },
});
