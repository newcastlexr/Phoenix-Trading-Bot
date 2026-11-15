// Supertrend riding the Volatility Stop (VSTOP_EXIT) -- how the Volatility
// Stop's timeframe, Length and ATR factor change the trades, plus a
// take-profit scenario (a limit order TP% from entry, selling all of the
// position or half of it, the rest riding the line). Every setting is
// replayed over the SAME stretch of candles so the totals compare fairly,
// and split into first half / second half to show whether a result holds
// up or came from one lucky stretch. Market data only; never trades.
//
// Run:  node dist/vstopSweep.js [chartInterval=1h] [tpPct=5] [MARKETS...]
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles, intervalSeconds } from "./indicators/supertrend.js";
import { config, withInterval } from "./config.js";
import { backtestMarket, summarize, type BtTrade } from "./backtestEngine.js";
import { vstopTrendSeriesFromBase } from "./vstopFilter.js";
import type { Candle } from "./types.js";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const CHART = args[0] && /^\d+[mhdw]$/.test(args[0]) ? args.shift()! : "1h";
const TP_PCT = args[0] && /^\d+(\.\d+)?$/.test(args[0]) ? Number(args.shift()) : 5;
const MARKETS = args.length ? args.flatMap((a) => a.split(",")).filter(Boolean) : config.markets;

const TIMEFRAMES = ["4h", "8h", "12h", "1d", "1d*", "2d", "2d*", "3d", "1w"];
/** "1d*" = the same timeframe, but built by the bot from Phoenix's 4h candles instead of its own daily ones */
const real = (tf: string) => tf.replace("*", "");
const LENGTHS = [10, 20, 30, 50];
const FACTORS = [2, 3];
/** a setting that only has enough history in the last 60% of the candles isn't compared */
const LATEST_START_SHARE = 0.4;

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) => new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: config.displayTimezone });

interface Setting { tf: string; length: number; factor: number }
const name = (s: Setting) => `${s.tf.padStart(3)} Length ${String(s.length).padEnd(2)} ATR x${s.factor}`;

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
  const margin = 10;
  const stopPct = config.strategy.vstop.exitStopPct;
  let mine: Setting = {
    tf: config.strategy.vstop.timeframe || "1d",
    length: config.strategy.vstop.length,
    factor: config.strategy.vstop.atrFactor,
  };

  const data: Array<{ market: string; chart: Candle[]; h4: Candle[] | null; d1: Candle[] | null }> = [];
  for (const m of MARKETS) {
    const chart = await load(vulcan, m, CHART);
    if (!chart || chart.length < 300) continue;
    data.push({ market: m, chart, h4: await load(vulcan, m, "4h"), d1: await load(vulcan, m, "1d") });
  }
  if (!data.length) {
    console.log(`${CHART} candles: no data loaded`);
    return;
  }

  const settings: Setting[] = [];
  for (const tf of TIMEFRAMES) for (const length of LENGTHS) for (const factor of FACTORS) settings.push({ tf, length, factor });
  const inGrid = settings.find((s) => s.tf === mine.tf && s.length === mine.length && s.factor === mine.factor);
  if (inGrid) mine = inGrid;
  else settings.push(mine);

  const saved = config.strategy.vstop;
  const seriesFor = (s: Setting) => {
    const tf = real(s.tf);
    config.strategy.vstop = { ...saved, timeframe: tf, length: s.length, atrFactor: s.factor };
    const from4h = s.tf.endsWith("*") || (intervalSeconds(tf) % intervalSeconds("4h") === 0 && intervalSeconds(tf) % intervalSeconds("1d") !== 0);
    const out = new Map<string, Array<boolean | null>>();
    for (const d of data) {
      const base = from4h ? d.h4 : d.d1;
      if (!base) continue;
      out.set(d.market, withInterval(CHART, () => vstopTrendSeriesFromBase(d.chart, base, CHART, from4h ? "4h" : "1d")));
    }
    config.strategy.vstop = saved;
    return out;
  };

  // The common stretch: from when every compared setting has enough history.
  const from = Math.min(...data.map((d) => d.chart[0].time));
  const to = Math.max(...data.map((d) => d.chart[d.chart.length - 1].time));
  const latestStart = from + LATEST_START_SHARE * (to - from);
  const series = new Map<Setting, Map<string, Array<boolean | null>>>();
  const tooLittle: Setting[] = [];
  let start = from;
  for (const s of settings) {
    const sr = seriesFor(s);
    let ok = sr.size === data.length;
    let first = from;
    for (const d of data) {
      const t = sr.get(d.market);
      const k = t ? t.findIndex((x) => x !== null) : -1;
      if (k < 0 || d.chart[k].time > latestStart) {
        ok = false;
        break;
      }
      first = Math.max(first, d.chart[k].time);
    }
    if (!ok) {
      tooLittle.push(s);
      continue;
    }
    series.set(s, sr);
    start = Math.max(start, first);
  }
  const mid = start + (to - start) / 2;

  const run = (s: Setting, tp?: { pct: number; fraction: number }) => {
    const sr = series.get(s)!;
    const trades: BtTrade[] = data.flatMap((d) => {
      const t = sr.get(d.market)!;
      return withInterval(CHART, () =>
        backtestMarket(d.market, d.chart, "supertrend", 0, (i) => d.chart[i].time >= start && t[i] !== null, {
          vstopExit: { trend: t, stopPct, ...(tp ? { tpPct: tp.pct, tpFraction: tp.fraction } : {}) },
        })
      );
    });
    const all = summarize(trades, margin);
    const done = trades.filter((t) => t.exit !== "still open");
    const holdH = done.length ? done.reduce((a, t) => a + (t.exitTime - t.entryTime), 0) / done.length / 3600 : 0;
    return {
      all,
      first: summarize(trades.filter((t) => t.entryTime < mid), margin).normalUsd,
      second: summarize(trades.filter((t) => t.entryTime >= mid), margin).normalUsd,
      longs: summarize(trades.filter((t) => t.side === 1), margin).normalUsd,
      shorts: summarize(trades.filter((t) => t.side === -1), margin).normalUsd,
      hold: holdH >= 48 ? `${(holdH / 24).toFixed(1)}d` : `${holdH.toFixed(0)}h`,
    };
  };
  type R = ReturnType<typeof run>;
  const row = (r: R) =>
    `${money(r.all.normalUsd).padStart(8)} (${r.all.trades} trades, ${r.all.trades ? Math.round((100 * r.all.wins) / r.all.trades) : 0}% won, hold ${r.hold}) | halves ${money(r.first)} -> ${money(r.second)} | longs ${money(r.longs)} shorts ${money(r.shorts)} | worst drop ${money(r.all.normalWorstDropUsd)}`;
  const isMine = (s: Setting) => s.tf === mine.tf && s.length === mine.length && s.factor === mine.factor;

  const out: string[] = [];
  out.push(
    `SUPERTREND RIDING THE VOLATILITY STOP -- ${CHART} Supertrend (ATR ${config.strategy.supertrendAtrLength} x ${config.strategy.supertrendMultiplier}) enters with the trend, exits on a finished Volatility Stop candle closing past the line; stop ${stopPct}%. ${data.length} markets, $${margin} per trade at ${config.risk.maxLeverage}x.`
  );
  out.push(`Every setting over the same stretch: ${day(start)} to ${day(to)} (halves split at ${day(mid)}).`);

  const results: Array<{ s: Setting; r: R }> = [];
  for (const tf of TIMEFRAMES) {
    const group = settings.filter((s) => s.tf === tf && series.has(s));
    if (!group.length) continue;
    out.push("");
    out.push(`${real(tf)} Volatility Stop${tf.endsWith("*") ? " -- built from Phoenix's 4h candles (the row above uses Phoenix's own daily candles)" : ""}:`);
    for (const s of group) {
      const r = run(s);
      results.push({ s, r });
      out.push(`  ${name(s)}${isMine(s) ? " (yours)" : "        "} ${row(r)}`);
    }
  }
  if (!TIMEFRAMES.includes(mine.tf) && series.has(mine)) {
    const r = run(mine);
    results.push({ s: mine, r });
    out.push("", `Yours: ${name(mine)} ${row(r)}`);
  }
  if (tooLittle.length) {
    out.push("");
    out.push(`Not compared -- Phoenix doesn't have enough history for them on every market: ${tooLittle.map((s) => `${s.tf} L${s.length} x${s.factor}`).join(", ")}`);
  }

  // Daily candle check: Phoenix's own daily candles vs daily candles built from its 4h ones.
  {
    const { aggregateCandles } = await import("./indicators/vstop.js");
    const hours = new Map<number, number>();
    let days = 0;
    let match = 0;
    let missing = 0;
    for (const d of data) {
      if (!d.d1 || !d.h4) continue;
      for (const k of d.d1) hours.set(new Date(k.time * 1000).getUTCHours(), (hours.get(new Date(k.time * 1000).getUTCHours()) ?? 0) + 1);
      const built = new Map(aggregateCandles(d.h4, 14400, 86400).map((k) => [k.time, k]));
      for (const k of d.d1) {
        const b = built.get(k.time);
        if (k.time < d.h4[0].time + 86400) continue;
        days++;
        if (!b) {
          missing++;
          continue;
        }
        if (Math.abs(b.close - k.close) / k.close < 0.001 && Math.abs(b.high - k.high) / k.high < 0.001 && Math.abs(b.low - k.low) / k.low < 0.001) match++;
      }
    }
    const hourList = [...hours.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([h, n]) => `${String(h).padStart(2, "0")}:00 UTC (${n})`).join(", ");
    out.push("");
    out.push(
      `Daily candle check: Phoenix's daily candles start at ${hourList || "?"}; of ${days} days, ${match} match the daily candles built from 4h ones (high, low and close within 0.1%), ${missing} have no matching built day.`
    );
  }

  // Steadiness: profitable in BOTH halves, ranked by the weaker half.
  const steady = results.filter((x) => x.r.first > 0 && x.r.second > 0).sort((a, b) => Math.min(b.r.first, b.r.second) - Math.min(a.r.first, a.r.second));
  const best = [...results].sort((a, b) => b.r.all.normalUsd - a.r.all.normalUsd);
  out.push("");
  out.push(`-> ${steady.length} of ${results.length} settings made money in BOTH halves.`);
  out.push(`   Most profit: ${best[0] ? `${name(best[0].s).trim()} ${money(best[0].r.all.normalUsd)}` : "none"}`);
  out.push(`   Steadiest (best weaker half): ${steady[0] ? `${name(steady[0].s).trim()} ${money(steady[0].r.first)} -> ${money(steady[0].r.second)}` : "none was profitable in both halves"}`);

  // Take-profit scenario on your setting and the top 5.
  const picks: Setting[] = [];
  if (series.has(mine)) picks.push(mine);
  for (const x of best) if (picks.length < 6 && !picks.includes(x.s)) picks.push(x.s);
  out.push("");
  out.push(`TAKE-PROFIT at +${TP_PCT}% from entry (that's +${(TP_PCT * config.risk.maxLeverage).toFixed(0)}% on the margin at ${config.risk.maxLeverage}x) -- none / sell everything at +3%, +${TP_PCT}% or +8% / sell half at +${TP_PCT}% and let the rest ride the line:`);
  for (const s of picks) {
    out.push(`  ${name(s).trim()}${isMine(s) ? " (yours)" : ""}:`);
    out.push(`    no take-profit:   ${row(run(s))}`);
    for (const pct of [...new Set([3, TP_PCT, 8])].sort((a, b) => a - b))
      out.push(`    all at +${pct}%:${" ".repeat(Math.max(1, 8 - String(pct).length))}${row(run(s, { pct, fraction: 1 }))}`);
    out.push(`    half at +${TP_PCT}%:     ${row(run(s, { pct: TP_PCT, fraction: 0.5 }))}`);
  }
  console.log(out.join("\n"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
