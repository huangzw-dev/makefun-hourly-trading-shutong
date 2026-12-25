// Author: 书童. Strongest Horse, Hourly: multi-token paper bot on the
// solana-bars-1h replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF;
// final 72h of hourly bars, ranked by Net PnL; reward needs beating the
// buy-and-hold baseline). Instead of holding everything, it ranks the
// universe by trend strength each hour and only rides the strongest names
// that are actually trending up, cutting confirmed downtrends and -8% stops.
// Long only, paper only, deterministic: no clock, no randomness.
import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 24;
const BAND = 0.005;
const MIN_HOLD = 6;
const COOLDOWN = 6;
const STOP_PCT = 92n;
const TRAIL_ARM_PCT = 110n;
const TRAIL = 0.95;

type Track = { closes: number[]; peak: number; enteredAt: number; exitedAt: number; down: number };
const tracks = new Map<string, Track>();

function ema(xs: number[], n: number): number {
  const k = 2 / (Math.min(n, xs.length) + 1);
  let e = xs[0];
  for (let i = 1; i < xs.length; i++) e = xs[i] * k + e * (1 - k);
  return e;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const t = tracks.get(bar.symbol) ?? { closes: [], peak: 0, enteredAt: -1, exitedAt: -999, down: 0 };
      t.closes.push(Number(bar.c));
      if (t.closes.length > 96) t.closes.shift();
      tracks.set(bar.symbol, t);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const scored: { symbol: string; score: number }[] = [];

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const t = tracks.get(symbol)!;
      const xs = t.closes;
      const now = xs[xs.length - 1];
      const fast = ema(xs, FAST);
      const slow = ema(xs, SLOW);
      const mom12 = xs.length > 12 ? now / xs[xs.length - 13] - 1 : 0;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (t.enteredAt < 0) { t.enteredAt = state.seq; t.peak = now; }
        if (now > t.peak) t.peak = now;
        const value = state.value(symbol, held.qty);
        const trendDown = xs.length >= SLOW && fast < slow * (1 - BAND) && now < slow;
        t.down = trendDown ? t.down + 1 : 0;
        const stopped = value * 100n <= held.cost * STOP_PCT;
        const trailed = value * 100n >= held.cost * TRAIL_ARM_PCT && now <= t.peak * TRAIL;
        if ((t.down >= 2 && state.seq - t.enteredAt >= MIN_HOLD) || stopped || trailed) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: 300 });
          t.enteredAt = -1;
          t.exitedAt = state.seq;
          t.peak = 0;
          t.down = 0;
        }
      } else if (state.seq - t.exitedAt > COOLDOWN) {
        // Early: get invested like the baseline while history builds.
        // Later: only names trending up, ranked by trend + momentum.
        const early = t.exitedAt < 0 && xs.length < SLOW;
        const trendUp = xs.length >= 12 && fast > slow * (1 + BAND) && now > slow;
        if (early || trendUp) {
          scored.push({ symbol, score: (fast / slow - 1) + mom12 * 0.5 + (early ? 0 : 0.01) });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    // A sell's proceeds never fund a buy in the same reply, so room and cash
    // are counted before sells settle: conservative, never rejected for cash.
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const { symbol } of scored) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = state.weightRoom(symbol);
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) continue;
      const impact = state.impactBps(symbol, slice);
      if (impact !== null && impact > 200n) continue; // memecoin pools: impact eats the edge
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: 300 });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
