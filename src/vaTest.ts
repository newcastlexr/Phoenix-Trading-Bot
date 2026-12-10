// Backtest of the owner's value-area range idea (2026-12-09), from the
// AAVP (Auto Anchored Volume Profile) lines:
//   - Levels come from the PREVIOUS finished day/week's volume profile, so
//     they're fixed for the whole period (today's developing profile redraws).
//   - Trades only while the last finished candle closed INSIDE the value area.
//     Closed outside: no orders, nothing new until it closes back inside.
//   - While inside: a limit buy waits at the Value Area Low and a limit sell
//     at the Value Area High. One trade at a time per market.
//   - Exit at a limit target (the POC, or the opposite value-area line) or a
//     stop beyond the line, sized as a share of the value area's width.
// Limit fills: when a candle trades through the line (maker fee). On the fill
// candle only the stop counts (worst case -- the order of moves inside a
// candle is unknown). Market data only; never trades.
//
// Run:  node dist/vaTest.js [MARKETS...]
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles } from "./indicators/supertrend.js";
import { priorProfiles, type Profile } from "./indicators/volumeProfile.js";
import { config, withInterval } from "./config.js";
import { summarize, stopPastLiquidation, type BtTrade } from "./backtestEngine.js";
import { vstopBaseInterval, vstopLabel, vstopTrendSeriesFromBase } from "./vstopFilter.js";
import type { Candle } from "./types.js";

const MARKETS = process.argv.slice(2).filter((a) => !a.startsWith("--")).flatMap((a) => a.split(",")).filter(Boolean);
const MARGIN = 10;
const SETUPS: Array<{ iv: string; period: "day" | "week" }> = [
  { iv: "1h", period: "week" },
  { iv: "15m", period: "week" },
  { iv: "1h", period: "day" },
  { iv: "15m", period: "day" },
];
const STOPS = [0.25, 0.5];
const TARGETS = ["poc", "edge"] as const;
type Target = (typeof TARGETS)[number];

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) =>
  new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: config.displayTimezone });
const pct = (name: string, d: number) => (Number(process.env[name]) || d) / 100;

export interface VaStats {
  trades: BtTrade[];
  wide: number;
  widths: number[]; // value-area width, % of price, at each entry
}

export function simulateVa(
  market: string,
  c: Candle[],
  prof: Array<Profile | null>,
  target: Target,
  stopFrac: number,
  allow: (i: number, side: 1 | -1) => boolean,
  from: number
): VaStats {
  const maker = pct("BACKTEST_MAKER_FEE_PCT", 0.005);
  const taker = pct("BACKTEST_TAKER_FEE_PCT", 0.035);
  const trades: BtTrade[] = [];
  const widths: number[] = [];
  let wide = 0;
  let pos: { side: 1 | -1; entry: number; stop: number; tp: number; at: number } | null = null;
  const exit = (px: number, i: number, why: BtTrade["exit"], fee: number) => {
    const p = pos!;
    trades.push({ market, side: p.side, entryTime: c[p.at].time, exitTime: c[i].time, ret: (p.side * (px - p.entry)) / p.entry - maker - fee, mult: 1, exit: why });
    pos = null;
  };
  for (let i = 1; i < c.length; i++) {
    const k = c[i];
    const held = pos as typeof pos;
    if (held) {
      const longSide = held.side === 1;
      const stopHit = longSide ? k.low <= held.stop : k.high >= held.stop;
      const gap = longSide ? k.open <= held.stop : k.open >= held.stop;
      if (stopHit) exit(gap ? k.open : held.stop, i, "stop", taker);
      else if (longSide ? k.high >= held.tp : k.low <= held.tp) {
        const through = longSide ? k.open >= held.tp : k.open <= held.tp;
        exit(through ? k.open : held.tp, i, "take-profit", maker);
      }
      continue;
    }
    const lv = prof[i];
    if (!lv || k.time < from) continue;
    const last = c[i - 1].close;
    if (!(last > lv.val && last < lv.vah)) continue; // outside the value area: no orders
    const width = lv.vah - lv.val;
    const longTouch = k.low <= lv.val && allow(i - 1, 1);
    const shortTouch = k.high >= lv.vah && allow(i - 1, -1);
    if (!longTouch && !shortTouch) continue;
    const side: 1 | -1 = longTouch && shortTouch ? (Math.abs(k.open - lv.val) <= Math.abs(lv.vah - k.open) ? 1 : -1) : longTouch ? 1 : -1;
    const line = side === 1 ? lv.val : lv.vah;
    const entry = side === 1 ? Math.min(k.open, line) : Math.max(k.open, line);
    const stop = line - side * stopFrac * width;
    const tp = target === "poc" ? lv.poc : side === 1 ? lv.vah : lv.val;
    if (side * (tp - entry) <= 0 || side * (entry - stop) <= 0) continue;
    if (stopPastLiquidation(entry, stop)) {
      wide++;
      continue;
    }
    widths.push((100 * width) / entry);
    pos = { side, entry, stop, tp, at: i };
    // Fill candle: only the stop is checked (worst case).
    if (side === 1 ? k.low <= stop : k.high >= stop) exit(stop, i, "stop", taker);
  }
  if (pos) exit(c[c.length - 1].close, c.length - 1, "still open", taker);
  return { trades, wide, widths };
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
  const markets = MARKETS.length ? MARKETS : config.markets;
  const out: string[] = [];
  out.push(
    `VALUE AREA RANGE (your AAVP idea): levels from the PREVIOUS finished day/week's volume profile (70% value area). Only while the last candle closed inside the value area: limit buy at the low line, limit sell at the high line. $${MARGIN} per trade at ${config.risk.maxLeverage}x, fees included (maker on limit fills).`
  );
  out.push("Target POC = exit at the red line; target EDGE = exit at the opposite white line. Stop = beyond the line by 25% or 50% of the value area's width. 'Wide' = skipped, stop past liquidation.");
  for (const { iv, period } of SETUPS) {
    const base = vstopBaseInterval(iv);
    const data: Array<{ market: string; c: Candle[]; prof: Array<Profile | null>; t: Array<boolean | null> }> = [];
    for (const m of markets) {
      const c = await load(vulcan, m, iv);
      if (!c || c.length < 300) continue;
      const b = base === iv ? c : await load(vulcan, m, base);
      const t = b ? withInterval(iv, () => vstopTrendSeriesFromBase(c, b, iv)) : c.map(() => null);
      data.push({ market: m, c, prof: priorProfiles(c, period), t });
    }
    out.push("");
    if (!data.length) {
      out.push(`${iv} candles, ${period}ly profile: no candles loaded`);
      continue;
    }
    // Common stretch: from when every market has a profile and the trend filter is ready.
    const ready = data.map((d) => {
      const k = d.c.findIndex((_, i) => d.prof[i] !== null && d.t[i] !== null);
      return k < 0 ? Infinity : d.c[k].time;
    });
    const usable = data.filter((_, k) => Number.isFinite(ready[k]));
    if (!usable.length) {
      out.push(`${iv} candles, ${period}ly profile: not enough history for a finished ${period} plus the trend filter`);
      continue;
    }
    const first = Math.max(...ready.filter((x) => Number.isFinite(x)));
    const last = Math.max(...usable.map((d) => d.c[d.c.length - 1].time));
    const mid = first + (last - first) / 2;
    const periods = Math.round((last - first) / (period === "day" ? 86400 : 604800));
    out.push(
      `${iv} candles, ${period.toUpperCase()}LY profile, ${day(first)} to ${day(last)} (~${periods} ${period}s), ${usable.length} markets. Trend filter = ${withInterval(iv, () => vstopLabel(iv))}.`
    );
    const rows: Array<{ name: string; net: number; both: boolean }> = [];
    for (const target of TARGETS) {
      for (const sf of STOPS) {
        for (const filt of [false, true]) {
          const r = usable.map((d) => simulateVa(d.market, d.c, d.prof, target, sf, (i, side) => !filt || d.t[i] === (side === 1), first));
          const trades = r.flatMap((x) => x.trades);
          const wide = r.reduce((a, x) => a + x.wide, 0);
          const widths = r.flatMap((x) => x.widths);
          const s = summarize(trades, MARGIN);
          const h1 = summarize(trades.filter((t) => t.entryTime < mid), MARGIN).normalUsd;
          const h2 = summarize(trades.filter((t) => t.entryTime >= mid), MARGIN).normalUsd;
          const lg = summarize(trades.filter((t) => t.side === 1), MARGIN).normalUsd;
          const sh = summarize(trades.filter((t) => t.side === -1), MARGIN).normalUsd;
          const done = trades.filter((t) => t.exit !== "still open");
          const holdH = done.length ? done.reduce((a, t) => a + t.exitTime - t.entryTime, 0) / done.length / 3600 : 0;
          const avgW = widths.length ? widths.reduce((a, x) => a + x, 0) / widths.length : 0;
          const name = `target ${target.toUpperCase()}, stop ${sf * 100}%${filt ? ", trend filter" : ""}`;
          rows.push({ name, net: s.normalUsd, both: h1 > 0 && h2 > 0 });
          out.push(`  ${name}:`);
          out.push(
            `    ${s.trades} trades, ${s.trades ? Math.round((100 * s.wins) / s.trades) : 0}% won, ${money(s.normalUsd)}, worst drop ${money(s.normalWorstDropUsd)}, hold ${holdH.toFixed(0)}h | halves ${money(h1)} -> ${money(h2)} | longs ${money(lg)} shorts ${money(sh)} | value area ${avgW.toFixed(1)}% wide, ${wide} wide stops`
          );
        }
      }
    }
    const best = [...rows].sort((a, b) => b.net - a.net)[0];
    out.push(`  -> best: ${best.name} (${money(best.net)}); ${rows.filter((r) => r.both).length} of ${rows.length} versions made money in BOTH halves.`);
  }
  console.log(out.join("\n"));
}

if (process.argv[1]?.endsWith("vaTest.js")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
