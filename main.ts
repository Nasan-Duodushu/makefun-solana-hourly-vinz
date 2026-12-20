// "Six-Hour Rotation, Cash Is a Position" — hourly Solana bars.
//
// The final window is 72 hourly bars with no leverage and no shorts, and
// a prize needs beating equal-weight buy-and-hold. That makes cash a
// real position: in a falling tape the winning move is mostly not owning
// the universe, and in a rising tape it is owning the smooth leaders
// rather than the loudest spike. So every six bars this bot
//   * scores each symbol on blended 12h/24h log-momentum, divided by a
//     volatility penalty, using shorter lookbacks while history is
//     still accumulating at the start of the window, and only when
//     both horizons and the price-versus-24h-mean agree it is rising
//     (a lone 12h bounce inside a downtrend is how fees get donated);
//   * holds up to four names with a positive score, each trimmed or
//     topped up toward 20% of equity (never near the 25% cap), so at
//     least a fifth of the book stays in cash as ballast;
//   * exits a name outright when its score turns non-positive or it
//     falls 7% below cost, sells before it buys, and lets the regular
//     target-weight trims keep the trade count comfortably above the
//     eight-trade guardrail without churning for its own sake.
// Deterministic: no clock, no randomness, ties broken by symbol name.
import { runBars, type OrderInput } from "./vendor/makefun-bars.ts";

const KEEP = 96; // hourly closes remembered per symbol
const EVERY = 6; // bars between rebalances
const MAX_NAMES = 4;
const TARGET_BPS = 2000n; // 20% of equity per name
const BAND_BPS = 250n; // ignore drift smaller than 2.5% of equity
const SLIPPAGE_BPS = 200;
const STOP = 0.93; // exit below 93% of cost

const closes = new Map<string, number[]>();
let lastDecision = -EVERY;

function momentum(series: number[], back: number): number | null {
  const span = Math.min(back, series.length - 1);
  if (span < 3) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - span];
  if (now <= 0 || then <= 0) return null;
  return Math.log(now / then) * (back / span); // scale partial spans up
}

function volatility(series: number[]): number {
  const tail = series.slice(-25);
  if (tail.length < 4) return 0.02;
  const rets: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    rets.push(Math.log(tail[i] / tail[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance) + 1e-9;
}

function score(series: number[]): number | null {
  const fast = momentum(series, 12);
  const slow = momentum(series, 24);
  if (fast === null || slow === null) return null;
  if (fast <= 0 || slow <= 0) return null; // both horizons must agree
  if (series.length >= 24) {
    const day = series.slice(-24);
    const mean = day.reduce((a, b) => a + b, 0) / day.length;
    if (series[series.length - 1] <= mean) return null; // above its day mean
  }
  return (0.6 * fast + 0.4 * slow) / (1 + 12 * volatility(series));
}

await runBars({
  onBatch(state) {
    for (const info of state.hello.symbols) {
      const close = state.close(info.symbol);
      if (close === null) continue;
      const price = Number(close) / 10 ** info.price_scale;
      const series = closes.get(info.symbol) ?? [];
      series.push(price);
      if (series.length > KEEP) series.shift();
      closes.set(info.symbol, series);
    }
    if (state.warmingUp) return [];
    if (state.seq - lastDecision < EVERY) return [];
    lastDecision = state.seq;

    const ranked = state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => ({ symbol, value: score(closes.get(symbol) ?? []) }))
      .filter(
        (row): row is { symbol: string; value: number } =>
          row.value !== null && row.value > 0,
      )
      .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, MAX_NAMES);
    const wanted = new Set(ranked.map((row) => row.symbol));

    // Exits first, alone: proceeds settle before any buy relies on them.
    const exits: OrderInput[] = [];
    for (const [symbol, position] of state.positions) {
      if (position.qty <= 0n) continue;
      const value = state.value(symbol, position.qty);
      const stopped =
        position.cost > 0n && Number(value) < STOP * Number(position.cost);
      if (!wanted.has(symbol) || stopped) {
        exits.push({
          side: "sell",
          symbol,
          qty: position.qty,
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    }
    if (exits.length > 0) return exits;

    const target = (TARGET_BPS * state.equity) / 10_000n;
    const band = (BAND_BPS * state.equity) / 10_000n;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let cash = state.cash;
    for (const row of ranked) {
      const held = state.positions.get(row.symbol);
      const value = held ? state.value(row.symbol, held.qty) : 0n;
      if (value > target + band && held) {
        // Trim the excess back toward target weight.
        const excess = value - target;
        const qty = (held.qty * excess) / value;
        if (qty > 0n) {
          orders.push({
            side: "sell",
            symbol: row.symbol,
            qty,
            max_slippage_bps: SLIPPAGE_BPS,
          });
        }
      } else if (value + band < target) {
        const room = state.weightRoom(row.symbol);
        let notional = target - value;
        if (notional > room) notional = room;
        if (notional > cash) notional = cash;
        if (notional >= minNotional) {
          orders.push({
            side: "buy",
            symbol: row.symbol,
            notional_quote_units: notional,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          cash -= notional;
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
