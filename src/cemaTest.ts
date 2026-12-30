// Backtest of the owner's Cipher B + 50/200 EMA pullback strategy
// (2026-12-30) on Phoenix's own candles, every market. Rules as live
// (indicators/cipherEma.ts): long when price closes above the 200 EMA, the
// candle reaches down to the 50 EMA, money flow green, WaveTrend below zero
// (short mirrored); enter at that candle's close; stop at the swing (lowest
// low / highest high of the last N candles); take-profit at R x the risk.
// If one candle touches both, the stop counts (worst case). Fees included.
//
// Results are in R -- 1R = the amount risked on a trade (the bot sizes each
// trade so a stop-out loses MAX_RISK_PER_TRADE_PCT of the account), so
// +10R at 3% risk is about +30% of the account before compounding.
// Market data only; never trades.
//
// Run:  node dist/cemaTest.js [intervals=1h,4h,12h] [MARKETS...]
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles } from "./indicators/supertrend.js";
import { aggregateCandles, cipherEmaAt, cipherMoneyFlow, emaSeries, type CipherEmaSettings } from "./indicators/cipherEma.js";
import { computeWaveTrend } from "./indicators/wavetrend.js";
import { config } from "./config.js";
import type { Candle } from "./types.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const INTERVALS = args[0] && /^\d+[mhdw](,\d+[mhdw])*$/.test(args[0]) ? args.shift()!.split(",") : ["1h", "4h", "12h"];
const MARKETS = args.length ? args.flatMap((a) => a.split(",")).filter(Boolean) : config.markets;
const FEE = (Number(process.env.BACKTEST_TAKER_FEE_PCT) || 0.035) / 100;
const LOOKBACKS = [5, 10, 20];
const RRS = [1.5, 2, 3];

const day = (t: number) =>
  new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: config.displayTimezone });
const r1 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(1)}R`;
const r2 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

interface T {
  market: string;
  side: 1 | -1;
  at: number;
  r: number;
  exit: "stop" | "tp" | "open";
}

interface Prepared {
  market: string;
  c: Candle[];
  pre: { e50: number[]; e200: number[]; wt1: number[]; mfi: number[] };
}

function simulate(d: Prepared, s: CipherEmaSettings, from: number): T[] {
  const { c } = d;
  const out: T[] = [];
  let pos: { side: 1 | -1; entry: number; stop: number; tp: number; at: number } | null = null;
  const done = (px: number, exit: T["exit"]) => {
    const p = pos!;
    const risk = Math.abs(p.entry - p.stop);
    out.push({ market: d.market, side: p.side, at: p.at, r: (p.side * (px - p.entry) - FEE * (p.entry + px)) / risk, exit });
    pos = null;
  };
  for (let i = from; i < c.length; i++) {
    if (pos) {
      const p = pos;
      const hitS = p.side === 1 ? c[i].low <= p.stop : c[i].high >= p.stop;
      const hitT = p.side === 1 ? c[i].high >= p.tp : c[i].low <= p.tp;
      const gapS = p.side === 1 ? c[i].open <= p.stop : c[i].open >= p.stop;
      const gapT = p.side === 1 ? c[i].open >= p.tp : c[i].open <= p.tp;
      if (gapS) done(c[i].open, "stop");
      else if (gapT) done(c[i].open, "tp");
      else if (hitS) done(p.stop, "stop");
      else if (hitT) done(p.tp, "tp");
      continue;
    }
    const g = cipherEmaAt(c, i, c[i].close, s, d.pre);
    if (g.side !== 0) pos = { side: g.side, entry: c[i].close, stop: g.stop!, tp: g.tp!, at: c[i].time };
  }
  if (pos) done(c[c.length - 1].close, "open");
  return out;
}

async function load(vulcan: VulcanClient, market: string, iv: string): Promise<Candle[] | null> {
  const fetchIv = iv === "12h" ? "4h" : iv;
  for (const n of [2000, 1000, 500]) {
    try {
      const raw = await vulcan.getRecentCandles(market, n, fetchIv);
      return closedCandles(iv === "12h" ? aggregateCandles(raw, 3, 14400) : raw, iv);
    } catch {
      /* try fewer */
    }
  }
  return null;
}

async function main() {
  const base = config.strategy.cipherEma;
  const vulcan = new VulcanClient();
  const out: string[] = [];
  out.push(
    `CIPHER B + EMA ${base.fast}/${base.slow} PULLBACK -- enter at the close of the candle that reaches the ${base.fast} EMA (trend by the ${base.slow} EMA, money flow and WaveTrend as your rules); stop at the swing (lowest low / highest high of the last N candles); take-profit at R x the risk. Setups with a stop over ${base.maxStopPct}% or under ${base.minStopPct}% away skipped. Fees included. 1R = what one trade risks (${config.risk.maxRiskPerTradePct}% of the account in your settings).`
  );
  for (const iv of INTERVALS) {
    const warm = base.slow + 60;
    const data: Prepared[] = [];
    const short: string[] = [];
    for (const m of MARKETS) {
      const c = await load(vulcan, m, iv);
      if (!c || c.length < warm + 30) {
        short.push(m);
        continue;
      }
      const closes = c.map((k) => k.close);
      data.push({ market: m, c, pre: { e50: emaSeries(closes, base.fast), e200: emaSeries(closes, base.slow), wt1: computeWaveTrend(c).wt1, mfi: cipherMoneyFlow(c) } });
    }
    out.push("");
    if (!data.length) {
      out.push(`${iv}: no market has enough history (${warm}+ candles) yet.`);
      continue;
    }
    const first = Math.min(...data.map((d) => d.c[warm].time));
    const last = Math.max(...data.map((d) => d.c[d.c.length - 1].time));
    const mid = first + (last - first) / 2;
    out.push(
      `${iv} candles, ${day(first)} to ${day(last)}, ${data.length} markets${short.length ? ` (${short.length} left out, under ${warm + 30} candles of history: ${short.slice(0, 12).join(" ")}${short.length > 12 ? " ..." : ""})` : ""}.`
    );
    let best: { name: string; total: number } | null = null;
    let steady = 0;
    let rows = 0;
    for (const lb of LOOKBACKS) {
      for (const rr of RRS) {
        const s = { ...base, swingLookback: lb, rr };
        const trades = data.flatMap((d) => simulate(d, s, warm));
        rows++;
        if (!trades.length) {
          out.push(`  swing ${lb} candles, TP ${rr}R: no trades`);
          continue;
        }
        const sum = (xs: T[]) => xs.reduce((a, t) => a + t.r, 0);
        const total = sum(trades);
        const won = trades.filter((t) => t.r > 0).length;
        const h1 = sum(trades.filter((t) => t.at < mid));
        const h2 = sum(trades.filter((t) => t.at >= mid));
        const lg = sum(trades.filter((t) => t.side === 1));
        const sh = sum(trades.filter((t) => t.side === -1));
        let peak = 0;
        let cum = 0;
        let worst = 0;
        for (const t of [...trades].sort((a, b) => a.at - b.at)) {
          cum += t.r;
          peak = Math.max(peak, cum);
          worst = Math.min(worst, cum - peak);
        }
        const name = `swing ${lb} candles, TP ${rr}R${lb === base.swingLookback && rr === base.rr ? " (current setting)" : ""}`;
        if (h1 > 0 && h2 > 0) steady++;
        if (!best || total > best.total) best = { name, total };
        out.push(
          `  ${name}: ${trades.length} trades, ${Math.round((100 * won) / trades.length)}% won, ${r1(total)} (${r2(total / trades.length)} per trade), worst drop ${r1(worst)} | halves ${r1(h1)} -> ${r1(h2)} | longs ${r1(lg)} shorts ${r1(sh)}`
        );
      }
    }
    if (best) out.push(`  -> best: ${best.name} (${r1(best.total)}); ${steady} of ${rows} versions made money in BOTH halves.`);
    // Per-market split for the current setting, to see whether a few coins carry it.
    const cur = data.map((d) => ({ m: d.market, t: simulate(d, base, warm) })).filter((x) => x.t.length);
    const byM = cur.map((x) => ({ m: x.m, n: x.t.length, r: x.t.reduce((a, t) => a + t.r, 0) })).sort((a, b) => b.r - a.r);
    if (byM.length) {
      out.push(`  current setting by market (best -> worst): ${byM.map((x) => `${x.m} ${r1(x.r)}/${x.n}`).join(", ")}`);
    }
  }
  console.log(out.join("\n"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
