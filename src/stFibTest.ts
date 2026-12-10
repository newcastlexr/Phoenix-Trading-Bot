// Backtest of the owner's Supertrend pullback idea (2026-12-10): after a
// finished candle closes through the Supertrend line, don't enter at once --
// measure the swing (low -> high for a long), wait with a limit order at the
// 0.5 Fibonacci level, stop at 0.886. Cancelled after 24 candles, or on an
// opposite Supertrend flip, if it hasn't filled. Only in the direction of
// the Volatility Stop trend filter (as the live Supertrend trades are).
//
// Three ways to measure the swing (for a long; shorts mirrored):
//   SINCE FLIP:  low = lowest low since the Supertrend last flipped down;
//                high = highest high since that low, moving up with each new
//                high until the order fills (the limit moves with it).
//   FIXED:       same low; high fixed at the flip candle -- the limit never moves.
//   PIVOTS:      the latest confirmed 5-bar pivot low, then the latest
//                confirmed pivot high after it (a pivot shows 5 candles late).
//   FAST VSTOP:  a fast Volatility Stop (owner's settings: Length 2, x2,
//                source (H+L)/2) as a zigzag -- each flip ends a swing. Low =
//                lowest low of its last red stretch; high = highest high of the
//                green stretch after it (still growing while it's green).
//   MOVING AVG:  the same with price closing above/below a moving average
//                (SMA 9 and SMA 36, the owner's MA ribbon): low = lowest low of the last stretch below
//                it; high = highest high since price crossed above.
// Compared with entering right at the flip (today's way). Take-profits: the
// swing high (0), -0.382, -0.618, half at -0.382 + rest at -0.618, or riding
// the Volatility Stop (exit when it flips). Market data only; never trades.
//
// Run:  node dist/stFibTest.js [intervals=1h,15m] [MARKETS...]
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles, computeSupertrend } from "./indicators/supertrend.js";
import { computeVStop } from "./indicators/vstop.js";
import { config, withInterval } from "./config.js";
import { summarize, stopPastLiquidation, type BtTrade } from "./backtestEngine.js";
import { vstopBaseInterval, vstopLabel, vstopTrendSeriesFromBase } from "./vstopFilter.js";
import type { Candle } from "./types.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const INTERVALS = args[0] && /^\d+[mhdw](,\d+[mhdw])*$/.test(args[0]) ? args.shift()!.split(",") : ["1h", "15m"];
const MARKETS = args.length ? args.flatMap((a) => a.split(",")).filter(Boolean) : config.markets;
const MARGIN = 10;
const WAIT = 24;
const PIVOT = 5;

export type Mode = "market" | "since" | "fixed" | "pivot" | "vstop" | "sma9" | "sma36";
const SEGMENT_MODES: Mode[] = ["vstop", "sma9", "sma36"];
export function aboveMa(c: Candle[], len: number, ema: boolean): boolean[] {
  const out: boolean[] = [];
  let ma = NaN;
  let sum = 0;
  for (let i = 0; i < c.length; i++) {
    if (ema) ma = i === 0 ? c[0].close : ma + (2 / (len + 1)) * (c[i].close - ma);
    else {
      sum += c[i].close;
      if (i >= len) sum -= c[i - len].close;
      ma = i >= len - 1 ? sum / len : NaN;
    }
    out.push(Number.isNaN(ma) ? i > 0 && out[i - 1] : c[i].close >= ma);
  }
  return out;
}
const SWING_LEN = Number(process.env.SWING_VSTOP_LENGTH) || 2;
const SWING_X = Number(process.env.SWING_VSTOP_FACTOR) || 2;
export const swingVStop = (c: Candle[]) => computeVStop(c, SWING_LEN, SWING_X, (k) => (k.high + k.low) / 2).map((p) => p.trendUp);
export type Exit = "swing" | "x382" | "x618" | "split" | "ride";
const MODES: Mode[] = ["market", "since", "fixed", "pivot", "vstop", "sma9", "sma36"];
const EXITS: Exit[] = ["swing", "x382", "x618", "split", "ride"];
const MODE_NAME: Record<Mode, string> = { market: "ENTER AT FLIP (today)", since: "LIMIT 0.5, swing since flip", fixed: "LIMIT 0.5, high fixed at flip", pivot: "LIMIT 0.5, pivot swings", vstop: `LIMIT 0.5, fast VStop swings (${SWING_LEN}, x${SWING_X})`, sma9: "LIMIT 0.5, swings around the SMA 9", sma36: "LIMIT 0.5, swings around the SMA 36" };
const EXIT_NAME: Record<Exit, string> = { swing: "TP swing high", x382: "TP -0.382", x618: "TP -0.618", split: "half -0.382 + rest -0.618", ride: "ride the VStop" };

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) =>
  new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: config.displayTimezone });
const pct = (name: string, d: number) => (Number(process.env[name]) || d) / 100;

function isPivot(c: Candle[], p: number, high: boolean): boolean {
  if (p - PIVOT < 0 || p + PIVOT >= c.length) return false;
  const v = high ? c[p].high : c[p].low;
  for (let k = p - PIVOT; k <= p + PIVOT; k++) {
    if (k === p) continue;
    const w = high ? c[k].high : c[k].low;
    if (k < p ? (high ? w >= v : w <= v) : high ? w > v : w < v) return false;
  }
  return true;
}

export interface FibStats {
  trades: BtTrade[];
  unfilled: number;
  wide: number;
}

/**
 * trend[i]: the Volatility Stop's direction known at candle i's close (null = not ready).
 */
export function simulateStFib(market: string, c: Candle[], up: boolean[], trend: Array<boolean | null>, mode: Mode, exit: Exit, from: number, swing: boolean[] = []): FibStats {
  // Fast-VStop stretches: segStart[i] = first candle of the stretch candle i is in.
  const segStart: number[] = [];
  for (let i = 0; i < swing.length; i++) segStart.push(i > 0 && swing[i] === swing[i - 1] ? segStart[i - 1] : i);
  const maker = pct("BACKTEST_MAKER_FEE_PCT", 0.005);
  const taker = pct("BACKTEST_TAKER_FEE_PCT", 0.035);
  const trades: BtTrade[] = [];
  let unfilled = 0;
  let wide = 0;
  const flips: number[] = [];
  for (let i = 1; i < c.length; i++) if (up[i] !== up[i - 1]) flips.push(i);

  type Pos = { side: 1 | -1; entry: number; stop: number; tp: number | null; tp2: number | null; half: number | null; at: number; entryFee: number };
  let pos: Pos | null = null;
  let busyUntil = -1; // no new setup while a trade or an order from an earlier flip is live
  const close = (px: number, i: number, why: BtTrade["exit"], fee: number) => {
    const p = pos!;
    const ret = (p.side * (px - p.entry)) / p.entry - p.entryFee - fee;
    trades.push({ market, side: p.side, entryTime: c[p.at].time, exitTime: c[i].time, ret: p.half === null ? ret : 0.5 * p.half + 0.5 * ret, mult: 1, exit: why });
    pos = null;
  };
  // Runs an open position from candle i on; returns the candle it closed on.
  const run = (i0: number): number => {
    for (let i = i0; i < c.length; i++) {
      const p = pos!;
      const k = c[i];
      const long = p.side === 1;
      if (i > p.at || i === i0) {
        const stopHit = long ? k.low <= p.stop : k.high >= p.stop;
        if (stopHit) {
          close((long ? k.open <= p.stop : k.open >= p.stop) ? k.open : p.stop, i, "stop", taker);
          return i;
        }
        if (i === p.at && mode !== "market") continue; // limit-fill candle: only the stop counts
        const reached = (x: number) => (long ? k.high >= x : k.low <= x);
        const fillAt = (x: number) => ((long ? k.open >= x : k.open <= x) ? k.open : x);
        if (p.tp !== null) {
          if (p.tp2 !== null && p.half === null && reached(p.tp)) {
            p.half = (p.side * (fillAt(p.tp) - p.entry)) / p.entry - p.entryFee - maker;
            p.tp = p.tp2;
          }
          if (reached(p.tp)) {
            close(fillAt(p.tp), i, "take-profit", maker);
            return i;
          }
        } else if (trend[i] !== null && trend[i] !== long && i + 1 < c.length) {
          close(c[i + 1].open, i + 1, "trend flip", taker);
          return i + 1;
        }
      }
    }
    close(c[c.length - 1].close, c.length - 1, "still open", taker);
    return c.length - 1;
  };
  const targets = (side: 1 | -1, L: number, H: number) => {
    // For a long, L = swing low, H = swing high (shorts: L = swing high, H = swing low).
    const r = H - L;
    const ext = (x: number) => H + x * r;
    if (exit === "swing") return { tp: H, tp2: null };
    if (exit === "x382") return { tp: ext(0.382), tp2: null };
    if (exit === "x618") return { tp: ext(0.618), tp2: null };
    if (exit === "split") return { tp: ext(0.382), tp2: ext(0.618) };
    return { tp: null, tp2: null };
  };
  const open = (side: 1 | -1, entry: number, L: number, H: number, at: number, fee: number): number => {
    const stop = H - 0.886 * (H - L);
    const t = targets(side, L, H);
    if (side * (entry - stop) <= 0 || (t.tp !== null && side * (t.tp - entry) <= 0)) return at;
    if (stopPastLiquidation(entry, stop)) {
      wide++;
      return at;
    }
    pos = { side, entry, stop, tp: t.tp, tp2: t.tp2, half: null, at, entryFee: fee };
    return run(at);
  };

  for (let n = 0; n < flips.length; n++) {
    const f = flips[n];
    if (f <= busyUntil || c[f].time < from || f + 1 >= c.length) continue;
    const side: 1 | -1 = up[f] ? 1 : -1;
    if (trend[f] === null || trend[f] !== (side === 1)) continue; // trend filter
    const nextFlip = n + 1 < flips.length ? flips[n + 1] : c.length;
    const prevFlip = n > 0 ? flips[n - 1] : 0;
    const ext = (i: number) => (side === 1 ? c[i].high : c[i].low); // in the trade's direction
    const opp = (i: number) => (side === 1 ? c[i].low : c[i].high); // the swing's start
    const better = (a: number, b: number) => (side === 1 ? a > b : a < b);
    // The leg's start: lowest low (long) since the last flip, up to the flip candle.
    let li = prevFlip;
    for (let i = prevFlip; i <= f; i++) if (better(opp(li), opp(i))) li = i;
    const L0 = opp(li);
    if (mode === "market") {
      let H = ext(li);
      for (let i = li; i <= f; i++) if (better(ext(i), H)) H = ext(i);
      busyUntil = open(side, c[f + 1].open, L0, H, f + 1, taker);
      continue;
    }
    let filled = false;
    const last = Math.min(f + WAIT, nextFlip - 1, c.length - 1);
    for (let j = f + 1; j <= last; j++) {
      // Levels known at candle j-1's close.
      let L = L0;
      let H: number | null = null;
      if (SEGMENT_MODES.includes(mode)) {
        const idx = j - 1;
        if (idx >= swing.length) continue;
        const inTrade = swing[idx] === (side === 1); // the stretch moving in the trade's direction
        const endA = inTrade ? idx : segStart[idx] - 1; // the "high" stretch (for a long) ends here
        if (endA < 0) continue;
        const startA = segStart[endA];
        const endB = startA - 1; // the "low" stretch before it
        if (endB < 0) continue;
        const startB = segStart[endB];
        H = ext(startA);
        for (let i = startA; i <= endA; i++) if (better(ext(i), H)) H = ext(i);
        L = opp(startB);
        for (let i = startB; i <= endB; i++) if (better(L, opp(i))) L = opp(i);
      } else if (mode === "fixed") {
        H = ext(li);
        for (let i = li; i <= f; i++) if (better(ext(i), H)) H = ext(i);
      } else if (mode === "since") {
        H = ext(li);
        for (let i = li; i <= j - 1; i++) if (better(ext(i), H)) H = ext(i);
      } else {
        // Latest confirmed pivot start, then the latest confirmed pivot end after it.
        let pl = -1;
        for (let p = j - 1 - PIVOT; p >= Math.max(0, j - 1 - 300); p--) {
          if (isPivot(c, p, side === -1)) {
            pl = p;
            break;
          }
        }
        if (pl < 0) continue;
        L = opp(pl);
        for (let p = j - 1 - PIVOT; p > pl; p--) {
          if (isPivot(c, p, side === 1)) {
            H = ext(p);
            break;
          }
        }
        if (H === null) continue;
      }
      if (!better(H, L)) continue;
      const entry = H - 0.5 * (H - L);
      const k = c[j];
      if (side === 1 ? k.low <= entry : k.high >= entry) {
        const px = side === 1 ? Math.min(k.open, entry) : Math.max(k.open, entry);
        busyUntil = open(side, px, L, H, j, maker);
        filled = true;
        break;
      }
    }
    if (!filled) {
      unfilled++;
      busyUntil = Math.max(busyUntil, last);
    }
  }
  return { trades, unfilled, wide };
}

async function load(vulcan: VulcanClient, market: string, iv: string): Promise<Candle[] | null> {
  for (const n of [2000, 1000, 500]) {
    try {
      return closedCandles(await vulcan.getRecentCandles(market, n, iv), iv);
    } catch {
      /* try fewer */
    }
  }
  return null;
}

async function main() {
  const vulcan = new VulcanClient();
  const s = config.strategy;
  const out: string[] = [];
  out.push(
    `SUPERTREND PULLBACK (your Fib idea): Supertrend ATR ${s.supertrendAtrLength} x${s.supertrendMultiplier}. After a candle closes through the line, a limit order waits at the 0.5 Fib of the swing; stop at 0.886; cancelled after ${WAIT} candles or an opposite flip. Only with the Volatility Stop trend. $${MARGIN} per trade at ${config.risk.maxLeverage}x, fees included (maker on limit fills).`
  );
  out.push(
    "Swing: SINCE FLIP = low since the last opposite flip, high moving up until filled; FIXED = high at the flip candle; PIVOTS = 5-bar pivots; FAST VSTOP / SMA 9 / SMA 36 = each flip of the fast Volatility Stop, or each close across the average, ends a swing. ENTER AT FLIP = today's way, same stop/targets. 'unfilled' = orders cancelled before price came back. 'wide' = skipped, stop past liquidation."
  );
  for (const iv of INTERVALS) {
    const base = vstopBaseInterval(iv);
    const data: Array<{ market: string; c: Candle[]; up: boolean[]; t: Array<boolean | null>; sw: Record<string, boolean[]> }> = [];
    for (const m of MARKETS) {
      const c = await load(vulcan, m, iv);
      if (!c || c.length < 300) continue;
      const b = base === iv ? c : await load(vulcan, m, base);
      const t = b ? withInterval(iv, () => vstopTrendSeriesFromBase(c, b, iv)) : c.map(() => null);
      const st = computeSupertrend(c, s.supertrendAtrLength, s.supertrendMultiplier);
      data.push({ market: m, c, up: st.map((p) => p.up), t, sw: { vstop: swingVStop(c), sma9: aboveMa(c, 9, false), sma36: aboveMa(c, 36, false) } });
    }
    out.push("");
    if (!data.length) {
      out.push(`${iv}: no candles loaded`);
      continue;
    }
    const ready = data.map((d) => {
      const k = d.t.findIndex((x) => x !== null);
      return k < 0 ? Infinity : d.c[Math.max(k, s.supertrendAtrLength + 5)].time;
    });
    const usable = data.filter((_, k) => Number.isFinite(ready[k]));
    const first = Math.max(...ready.filter((x) => Number.isFinite(x)));
    const last = Math.max(...usable.map((d) => d.c[d.c.length - 1].time));
    const mid = first + (last - first) / 2;
    out.push(`${iv} candles, ${day(first)} to ${day(last)}, ${usable.length} markets. Trend filter = ${withInterval(iv, () => vstopLabel(iv))}.`);
    const rows: Array<{ name: string; net: number; both: boolean }> = [];
    for (const mode of MODES) {
      out.push(`  ${MODE_NAME[mode]}:`);
      for (const ex of EXITS) {
        const r = usable.map((d) => simulateStFib(d.market, d.c, d.up, d.t, mode, ex, first, d.sw[mode] ?? []));
        const trades = r.flatMap((x) => x.trades);
        const unfilled = r.reduce((a, x) => a + x.unfilled, 0);
        const wide = r.reduce((a, x) => a + x.wide, 0);
        const sm = summarize(trades, MARGIN);
        const h1 = summarize(trades.filter((t) => t.entryTime < mid), MARGIN).normalUsd;
        const h2 = summarize(trades.filter((t) => t.entryTime >= mid), MARGIN).normalUsd;
        const lg = summarize(trades.filter((t) => t.side === 1), MARGIN).normalUsd;
        const sh = summarize(trades.filter((t) => t.side === -1), MARGIN).normalUsd;
        rows.push({ name: `${MODE_NAME[mode]}, ${EXIT_NAME[ex]}`, net: sm.normalUsd, both: h1 > 0 && h2 > 0 });
        out.push(
          `    ${EXIT_NAME[ex]}: ${sm.trades} trades, ${sm.trades ? Math.round((100 * sm.wins) / sm.trades) : 0}% won, ${money(sm.normalUsd)}, worst drop ${money(sm.normalWorstDropUsd)} | halves ${money(h1)} -> ${money(h2)} | longs ${money(lg)} shorts ${money(sh)}${mode === "market" ? "" : ` | ${unfilled} unfilled`}${wide ? `, ${wide} wide` : ""}`
        );
      }
    }
    const best = [...rows].sort((a, b) => b.net - a.net)[0];
    out.push(`  -> best: ${best.name} (${money(best.net)}); ${rows.filter((r) => r.both).length} of ${rows.length} versions made money in BOTH halves.`);
  }
  console.log(out.join("\n"));
}

if (process.argv[1]?.endsWith("stFibTest.js")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
