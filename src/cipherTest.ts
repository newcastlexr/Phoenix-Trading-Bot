// Backtest of VuManChu Cipher B signals (owner's request, 2026-11-16).
// Entries: the buy/sell circles (WaveTrend crossing in oversold/overbought),
// or the divergence dots. Exits: the first opposite wave cross (small dot),
// or the next opposite signal of the same kind -- both with a fixed stop.
// Each with and without the Volatility Stop trend filter (your settings),
// all over the same stretch of candles. Market data only; never trades.
//
// Run:  node dist/cipherTest.js [intervals=1h,4h] [stopPct=5] [MARKETS...]
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles } from "./indicators/supertrend.js";
import { computeWaveTrend, type WaveTrend } from "./indicators/wavetrend.js";
import { config, withInterval } from "./config.js";
import { summarize, stopPastLiquidation, type BtTrade } from "./backtestEngine.js";
import { vstopBaseInterval, vstopLabel, vstopTrendSeriesFromBase } from "./vstopFilter.js";
import type { Candle } from "./types.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const INTERVALS = args[0] && /^\d+[mhdw](,\d+[mhdw])*$/.test(args[0]) ? args.shift()!.split(",") : ["1h", "4h"];
const STOP_PCT = args[0] && /^\d+(\.\d+)?$/.test(args[0]) ? Number(args.shift()) : 5;
const MARKETS = args.length ? args.flatMap((a) => a.split(",")).filter(Boolean) : config.markets;
const MARGIN = 10;
const WARMUP = 60;

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) =>
  new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: config.displayTimezone });

type Entry = "circles" | "divergence";
type Exit = "dot" | "signal";

const fee = () => (Number(process.env.BACKTEST_TAKER_FEE_PCT) || 0.035) / 100;

function simulate(market: string, c: Candle[], w: WaveTrend, entry: Entry, exit: Exit, allow: (i: number, side: 1 | -1) => boolean): BtTrade[] {
  const f = fee();
  const longSig = entry === "circles" ? w.buy : w.bullDiv;
  const shortSig = entry === "circles" ? w.sell : w.bearDiv;
  const trades: BtTrade[] = [];
  let pos: { side: 1 | -1; entry: number; stop: number; at: number } | null = null;
  const close = (px: number, i: number, why: BtTrade["exit"]) => {
    const p = pos!;
    trades.push({ market, side: p.side, entryTime: c[p.at].time, exitTime: c[i].time, ret: (p.side * (px - p.entry)) / p.entry - 2 * f, mult: 1, exit: why });
    pos = null;
  };
  for (let i = WARMUP; i < c.length; i++) {
    if (pos && i >= pos.at) {
      const p = pos;
      const hit = p.side === 1 ? c[i].low <= p.stop : c[i].high >= p.stop;
      const gapped = p.side === 1 ? c[i].open <= p.stop : c[i].open >= p.stop;
      if (hit) close(gapped ? c[i].open : p.stop, i, "stop");
      else if (i + 1 < c.length) {
        const out =
          exit === "dot" ? (p.side === 1 ? w.crossDown[i] : w.crossUp[i]) : p.side === 1 ? shortSig[i] : longSig[i];
        if (out) close(c[i + 1].open, i + 1, "signal");
      }
    }
    if (!pos && i + 1 < c.length) {
      const side: 1 | -1 | 0 = longSig[i] ? 1 : shortSig[i] ? -1 : 0;
      if (side && allow(i, side)) {
        const e = c[i + 1].open;
        const stop = e * (1 - (side * STOP_PCT) / 100);
        if (!stopPastLiquidation(e, stop)) pos = { side, entry: e, stop, at: i + 1 };
      }
    }
  }
  if (pos) close(c[c.length - 1].close, c.length - 1, "still open");
  return trades;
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
  const out: string[] = [];
  out.push(
    `CIPHER B (VuManChu, default settings: WaveTrend 9/12/3, overbought 53 / oversold -53, divergences at 45/-65 and 15/-40) -- stop ${STOP_PCT}%, $${MARGIN} per trade at ${config.risk.maxLeverage}x, fees included.`
  );
  out.push("Entries: CIRCLES = buy/sell circles (waves cross while oversold/overbought); DIVERGENCE = divergence dots. Exits: DOT = first opposite wave cross; SIGNAL = next opposite signal of the same kind.");
  for (const iv of INTERVALS) {
    const base = vstopBaseInterval(iv);
    const data: Array<{ market: string; c: Candle[]; w: WaveTrend; t: Array<boolean | null> }> = [];
    for (const m of MARKETS) {
      const c = await load(vulcan, m, iv);
      if (!c || c.length < 300) continue;
      const b = base === iv ? c : await load(vulcan, m, base);
      const t = b ? withInterval(iv, () => vstopTrendSeriesFromBase(c, b, iv)) : c.map(() => null);
      data.push({ market: m, c, w: computeWaveTrend(c), t });
    }
    if (!data.length) {
      out.push("", `${iv}: no candles loaded`);
      continue;
    }
    // Same stretch for every row: from when the trend filter has enough history (where it ever does).
    const starts = data.map((d) => {
      const k = d.t.findIndex((x) => x !== null);
      return k < 0 ? Infinity : d.c[k].time;
    });
    const finite = starts.filter((x) => Number.isFinite(x));
    const start = finite.length ? Math.max(...finite) : -Infinity;
    const usable = data.filter((_, k) => Number.isFinite(starts[k]));
    const first = Math.max(start, Math.min(...usable.map((d) => d.c[WARMUP].time)));
    const last = Math.max(...usable.map((d) => d.c[d.c.length - 1].time));
    const mid = first + (last - first) / 2;
    const label = withInterval(iv, () => vstopLabel(iv));
    out.push("");
    out.push(
      `${iv} candles, ${day(first)} to ${day(last)}, ${usable.length} markets${usable.length < data.length ? ` (${data.length - usable.length} left out: not enough history for the trend filter)` : ""}. Trend filter = ${label}.`
    );
    const rows: Array<{ name: string; net: number; both: boolean }> = [];
    for (const entry of ["circles", "divergence"] as Entry[]) {
      for (const exit of ["dot", "signal"] as Exit[]) {
        for (const filt of [false, true]) {
          const trades = usable.flatMap((d) =>
            simulate(d.market, d.c, d.w, entry, exit, (i, side) => d.c[i].time >= first && (!filt || d.t[i] === (side === 1)))
          );
          const s = summarize(trades, MARGIN);
          const h1 = summarize(trades.filter((t) => t.entryTime < mid), MARGIN).normalUsd;
          const h2 = summarize(trades.filter((t) => t.entryTime >= mid), MARGIN).normalUsd;
          const lg = summarize(trades.filter((t) => t.side === 1), MARGIN).normalUsd;
          const sh = summarize(trades.filter((t) => t.side === -1), MARGIN).normalUsd;
          const done = trades.filter((t) => t.exit !== "still open");
          const holdH = done.length ? done.reduce((a, t) => a + t.exitTime - t.entryTime, 0) / done.length / 3600 : 0;
          const stops = trades.filter((t) => t.exit === "stop").length;
          const name = `${entry.toUpperCase()}, exit ${exit === "dot" ? "on opposite dot" : "on opposite signal"}${filt ? ", trend filter" : ""}`;
          rows.push({ name, net: s.normalUsd, both: h1 > 0 && h2 > 0 });
          out.push(`  ${name}:`);
          out.push(
            `    ${s.trades} trades, ${s.trades ? Math.round((100 * s.wins) / s.trades) : 0}% won, ${money(s.normalUsd)}, worst drop ${money(s.normalWorstDropUsd)}, hold ${holdH >= 48 ? `${(holdH / 24).toFixed(1)}d` : `${holdH.toFixed(0)}h`}, ${stops} stopped | halves ${money(h1)} -> ${money(h2)} | longs ${money(lg)} shorts ${money(sh)}`
          );
        }
      }
    }
    const best = [...rows].sort((a, b) => b.net - a.net)[0];
    const steady = rows.filter((r) => r.both).length;
    out.push(`  -> best: ${best.name} (${money(best.net)}); ${steady} of ${rows.length} versions made money in BOTH halves.`);
  }
  console.log(out.join("\n"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
