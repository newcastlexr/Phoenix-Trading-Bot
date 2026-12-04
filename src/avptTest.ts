// Backtest of the Anchored VWAP Pullback & Target Zones [PhenLabs] signals
// (owner's request, 2026-12-04). Each of the script's six profiles tested
// separately -- the script's "Auto-Optimize" picks whichever profile had the
// best past win rate on the chart, which can't be known in advance.
// Fills at the next candle's open, the script's own stop, fees included.
// Two ways to take profit:
//   LADDER: half off at TP1 (1R) and the stop moves to entry, the rest at TP3
//           -- the script's plan, fitted to the bot's two targets.
//   ALL AT TP2: the whole position at TP2, stop never moved.
// Both also close on the profile's next opposite signal (and reverse) or
// after 60 candles, as the script does. With and without the Volatility Stop
// trend filter (your settings). Market data only; never trades.
//
// Run:  node dist/avptTest.js [intervals=15m,1h,4h] [MARKETS...]
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles } from "./indicators/supertrend.js";
import { AVPT_PROFILES, computeAvpt, type AvptSignal } from "./indicators/avpt.js";
import { config, withInterval } from "./config.js";
import { summarize, stopPastLiquidation, type BtTrade } from "./backtestEngine.js";
import { vstopBaseInterval, vstopLabel, vstopTrendSeriesFromBase } from "./vstopFilter.js";
import type { Candle } from "./types.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const INTERVALS = args[0] && /^\d+[mhdw](,\d+[mhdw])*$/.test(args[0]) ? args.shift()!.split(",") : ["15m", "1h", "4h"];
const MARKETS = args.length ? args.flatMap((a) => a.split(",")).filter(Boolean) : config.markets;
const MARGIN = 10;
const WARMUP = 60;
const EXPIRY = 60;

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) =>
  new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: config.displayTimezone });
const fee = () => (Number(process.env.BACKTEST_TAKER_FEE_PCT) || 0.035) / 100;

type Plan = "ladder" | "tp2";

export interface SimStats {
  trades: BtTrade[];
  refused: number; // stop past liquidation at this leverage
  stopPcts: number[];
}

export function simulateAvpt(market: string, c: Candle[], sigs: AvptSignal[], plan: Plan, allow: (i: number, dir: 1 | -1) => boolean, from: number): SimStats {
  const f = fee();
  const at = new Map(sigs.map((s) => [s.i, s]));
  const trades: BtTrade[] = [];
  const stopPcts: number[] = [];
  let refused = 0;
  type Pos = { side: 1 | -1; entry: number; stop: number; tp1: number; final: number; at: number; half: number | null };
  let pos: Pos | null = null;
  const leg = (p: Pos, px: number) => (p.side * (px - p.entry)) / p.entry - 2 * f;
  const close = (px: number, i: number, why: BtTrade["exit"]) => {
    const p = pos!;
    const ret = p.half === null ? leg(p, px) : 0.5 * p.half + 0.5 * leg(p, px);
    trades.push({ market, side: p.side, entryTime: c[p.at].time, exitTime: c[i].time, ret, mult: 1, exit: why });
    pos = null;
  };
  const open = (s: AvptSignal, i: number) => {
    if (i >= c.length) return;
    const e = c[i].open;
    if (s.dir * (e - s.stop) <= 0) return; // opened past the stop already
    if (stopPastLiquidation(e, s.stop)) {
      refused++;
      return;
    }
    stopPcts.push((100 * Math.abs(e - s.stop)) / e);
    pos = { side: s.dir, entry: e, stop: s.stop, tp1: s.tp1, final: plan === "ladder" ? s.tp3 : s.tp2, at: i, half: null };
  };
  for (let i = WARMUP; i < c.length; i++) {
    const held = pos as Pos | null;
    if (held && i >= held.at) {
      const p: Pos = held;
      const hitStop = p.side === 1 ? c[i].low <= p.stop : c[i].high >= p.stop;
      const gapped = p.side === 1 ? c[i].open <= p.stop : c[i].open >= p.stop;
      if (hitStop) close(gapped ? c[i].open : p.stop, i, "stop");
      else {
        if (plan === "ladder" && p.half === null && (p.side === 1 ? c[i].high >= p.tp1 : c[i].low <= p.tp1)) {
          p.half = leg(p, p.tp1);
          p.stop = p.entry; // breakeven, from the next candle
        }
        if (p.side === 1 ? c[i].high >= p.final : c[i].low <= p.final) close(p.final, i, "take-profit");
        else if (i - p.at >= EXPIRY && i + 1 < c.length) close(c[i + 1].open, i + 1, "time limit");
      }
    }
    const s = at.get(i);
    if (s && c[i].time >= from && allow(i, s.dir) && i + 1 < c.length) {
      const cur = pos as Pos | null;
      if (cur && cur.side !== s.dir) close(c[i + 1].open, i + 1, "signal");
      if (!(pos as Pos | null)) open(s, i + 1);
    }
  }
  if (pos as Pos | null) close(c[c.length - 1].close, c.length - 1, "still open");
  return { trades, refused, stopPcts };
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
    `ANCHORED VWAP PULLBACK (PhenLabs AVPT, default settings: swing 10, impulse 1.4 ATR, 2 pullbacks per anchor, magnet targets) -- the script's own stop, $${MARGIN} per trade at ${config.risk.maxLeverage}x, fees included, filled at the next candle's open.`
  );
  out.push(
    "LADDER = half off at TP1 (1R) then stop to entry, rest at TP3. ALL@TP2 = everything at TP2, stop fixed. Both close on the next opposite signal or after 60 candles. 'Wide' = signals skipped because the stop was past liquidation at this leverage."
  );
  for (const iv of INTERVALS) {
    const base = vstopBaseInterval(iv);
    const data: Array<{ market: string; c: Candle[]; sigs: AvptSignal[][]; t: Array<boolean | null> }> = [];
    for (const m of MARKETS) {
      const c = await load(vulcan, m, iv);
      if (!c || c.length < 300) continue;
      const b = base === iv ? c : await load(vulcan, m, base);
      const t = b ? withInterval(iv, () => vstopTrendSeriesFromBase(c, b, iv)) : c.map(() => null);
      data.push({ market: m, c, sigs: computeAvpt(c), t });
    }
    if (!data.length) {
      out.push("", `${iv}: no candles loaded`);
      continue;
    }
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
    AVPT_PROFILES.forEach((prof, pi) => {
      for (const filt of [false, true]) {
        const run = (plan: Plan) => {
          const r = usable.map((d) => simulateAvpt(d.market, d.c, d.sigs[pi], plan, (i, dir) => !filt || d.t[i] === (dir === 1), first));
          return { trades: r.flatMap((x) => x.trades), refused: r.reduce((a, x) => a + x.refused, 0), stops: r.flatMap((x) => x.stopPcts) };
        };
        const L = run("ladder");
        const T = run("tp2");
        const s = summarize(L.trades, MARGIN);
        const t2 = summarize(T.trades, MARGIN);
        const h1 = summarize(L.trades.filter((t) => t.entryTime < mid), MARGIN).normalUsd;
        const h2 = summarize(L.trades.filter((t) => t.entryTime >= mid), MARGIN).normalUsd;
        const lg = summarize(L.trades.filter((t) => t.side === 1), MARGIN).normalUsd;
        const sh = summarize(L.trades.filter((t) => t.side === -1), MARGIN).normalUsd;
        const avgStop = L.stops.length ? L.stops.reduce((a, x) => a + x, 0) / L.stops.length : 0;
        const tps = L.trades.filter((t) => t.exit === "take-profit").length;
        const name = `${prof.name}${filt ? " + trend filter" : ""}`;
        rows.push({ name: `${name} (ladder)`, net: s.normalUsd, both: h1 > 0 && h2 > 0 });
        rows.push({ name: `${name} (all@TP2)`, net: t2.normalUsd, both: false });
        out.push(`  ${name}:`);
        out.push(
          `    LADDER ${s.trades} trades, ${s.trades ? Math.round((100 * s.wins) / s.trades) : 0}% won, ${money(s.normalUsd)}, worst drop ${money(s.normalWorstDropUsd)}, ${tps} hit TP3 | halves ${money(h1)} -> ${money(h2)} | longs ${money(lg)} shorts ${money(sh)}`
        );
        out.push(
          `    ALL@TP2 ${t2.trades ? Math.round((100 * t2.wins) / t2.trades) : 0}% won, ${money(t2.normalUsd)}, worst drop ${money(t2.normalWorstDropUsd)} | avg stop ${avgStop.toFixed(1)}%, ${L.refused} wide`
        );
      }
    });
    const best = [...rows].sort((a, b) => b.net - a.net)[0];
    const steady = rows.filter((r) => r.both).length;
    out.push(`  -> best: ${best.name} (${money(best.net)}); ${steady} of ${AVPT_PROFILES.length * 2} ladder versions made money in BOTH halves.`);
  }
  console.log(out.join("\n"));
}

if (process.argv[1]?.endsWith("avptTest.js")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
