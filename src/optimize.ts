// MRC settings optimizer. For each candle size, replays the Mean Reversion
// Channel on every market with every combination of length, inner and outer
// multipliers, stop size and momentum filter -- TUNING on the first 70% of
// the history and CHECKING the picks on the last 30% they never saw. The
// check numbers are the honest guide: settings that only shine in the
// tuning stretch were fitted to luck. Market data only; never trades.
//
// Run:  node dist/optimize.js            (5m, 1h and 4h)
//       node dist/optimize.js 1h SOL BTC (one candle size / some markets)
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles } from "./indicators/supertrend.js";
import { config } from "./config.js";
import { backtestMarket, summarize, SKIP_AGAINST, SKIP_WEAK_HALF, type BtTrade } from "./backtestEngine.js";
import type { Candle } from "./types.js";
import { vstopTrendSeriesFromBase } from "./vstopFilter.js";

// --focus: a finer grid around the round-1 winners (1h: inner 0.5 / outer 3.5),
// plus the Volatility Stop trend filter on higher timeframes.
const FOCUS = process.argv.includes("--focus");
const LENGTHS = FOCUS ? [75, 100, 125, 150, 200, 250] : [100, 150, 200, 250, 300];
const INNERS = FOCUS ? [0.25, 0.5, 0.75] : [0.5, 1, 1.5];
const OUTERS = FOCUS ? [3, 3.5, 4, 4.5, 5] : [1.5, 2, 2.5, 3, 3.5];
const STOPS = FOCUS ? [4, 5, 6, 8] : [2, 3, 4, 5, 6, 8];
const VSTOP_TFS = ["1d", "1w"];
const VSTOP_LENGTHS = [10, 20, 30, 50];
const VSTOP_FACTORS = [2, 3];
const FILTERS: Array<{ name: string; min: number }> = [
  { name: "no filter", min: 0 },
  { name: "skip momentum against", min: SKIP_AGAINST },
  { name: "skip weak momentum", min: SKIP_WEAK_HALF },
];
const TUNE_SHARE = 0.7;
const MIN_TUNE_TRADES = 20;

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) => new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: config.displayTimezone });

interface Combo { length: number; inner: number; outer: number; stop: number; filter: number }
interface Result { combo: Combo; tune: { usd: number; n: number; won: number }; check: { usd: number; n: number; won: number }; plateau?: number }

const label = (c: Combo) =>
  `length ${c.length}, inner ${c.inner}, outer ${c.outer}, stop ${c.stop}%${c.filter ? `, ${FILTERS[c.filter].name}` : ""}`;
const stats = (trades: BtTrade[], margin: number) => {
  const s = summarize(trades, margin);
  return { usd: s.normalUsd, n: s.trades, won: s.trades ? Math.round((100 * s.wins) / s.trades) : 0 };
};

async function load(vulcan: VulcanClient, market: string): Promise<Candle[] | null> {
  for (const n of [2000, 1000, 500]) {
    try {
      return closedCandles(await vulcan.getRecentCandles(market, n), config.candleInterval);
    } catch {
      /* try fewer */
    }
  }
  return null;
}

async function optimizeInterval(vulcan: VulcanClient, markets: string[], margin: number): Promise<string[]> {
  const data: Array<{ market: string; candles: Candle[] }> = [];
  for (const m of markets) {
    const c = await load(vulcan, m);
    if (c && c.length >= 700) data.push({ market: m, candles: c });
  }
  if (!data.length) return [`${config.candleInterval} candles: no data loaded`];
  const from = Math.min(...data.map((d) => d.candles[0].time));
  const to = Math.max(...data.map((d) => d.candles[d.candles.length - 1].time));
  const split = from + TUNE_SHARE * (to - from);

  const mine = config.strategy.mrc;
  const run = (c: Combo): Result => {
    config.strategy.mrc = { ...mine, length: c.length, innerMult: c.inner, outerMult: c.outer, stopPct: c.stop };
    const all = data.flatMap(({ market, candles }) => backtestMarket(market, candles, "mrc", FILTERS[c.filter].min));
    config.strategy.mrc = mine;
    return { combo: c, tune: stats(all.filter((t) => t.entryTime < split), margin), check: stats(all.filter((t) => t.entryTime >= split), margin) };
  };

  const results: Result[] = [];
  for (const length of LENGTHS)
    for (const inner of INNERS)
      for (const outer of OUTERS)
        if (outer > inner)
          for (const stop of STOPS)
            for (let filter = 0; filter < (FOCUS ? 2 : FILTERS.length); filter++) results.push(run({ length, inner, outer, stop, filter }));

  // Plateau: average tuning result of a combo and its neighbours (one step in one setting).
  const key = (c: Combo) => `${c.length}|${c.inner}|${c.outer}|${c.stop}|${c.filter}`;
  const byKey = new Map(results.map((r) => [key(r.combo), r]));
  const step = (arr: number[], v: number, d: number) => arr[arr.indexOf(v) + d];
  for (const r of results) {
    const c = r.combo;
    const near: Combo[] = [];
    for (const d of [-1, 1]) {
      near.push({ ...c, length: step(LENGTHS, c.length, d) }, { ...c, inner: step(INNERS, c.inner, d) }, { ...c, outer: step(OUTERS, c.outer, d) }, { ...c, stop: step(STOPS, c.stop, d) });
    }
    const vals = [r.tune.usd, ...near.map((n) => byKey.get(key(n))?.tune.usd).filter((v): v is number => v !== undefined)];
    r.plateau = vals.reduce((a, b) => a + b, 0) / vals.length;
  }

  const eligible = results.filter((r) => r.tune.n >= MIN_TUNE_TRADES);
  const topTune = [...eligible].sort((a, b) => b.tune.usd - a.tune.usd).slice(0, 5);
  const steadiest = [...eligible].sort((a, b) => b.plateau! - a.plateau!)[0];
  const top10 = [...eligible].sort((a, b) => b.tune.usd - a.tune.usd).slice(0, 10);
  const carried = top10.filter((r) => r.check.usd > 0).length;
  const yours = run({ length: mine.length, inner: mine.innerMult, outer: mine.outerMult, stop: mine.stopPct, filter: 0 });
  const line = (r: Result) =>
    `tuning ${money(r.tune.usd)} (${r.tune.n} trades, ${r.tune.won}% won) -> check ${money(r.check.usd)} (${r.check.n} trades, ${r.check.won}% won)`;

  const out = [
    `MRC OPTIMIZER -- ${config.candleInterval} candles, ${data.length} markets, ${results.length} setting combinations (source ${mine.source})`,
    `Tuned on ${day(from)} to ${day(split)}, checked on ${day(split)} to ${day(to)} (data the tuning never saw).`,
    `Your current settings (${label({ length: mine.length, inner: mine.innerMult, outer: mine.outerMult, stop: mine.stopPct, filter: 0 })}):`,
    `  ${line(yours)}`,
    `Best 5 in the tuning period:`,
    ...topTune.map((r, i) => `  ${i + 1}. ${label(r.combo)}\n     ${line(r)}`),
    `Steadiest (its neighbours did well too -- least likely to be luck):`,
    `  ${label(steadiest.combo)}`,
    `  ${line(steadiest)}`,
    `-> ${carried} of the 10 best tuning settings were still profitable in the check period. ${
      carried >= 7 ? "Good sign: MRC's edge on this candle size carries over." : carried >= 4 ? "Mixed: some edge, but the best tuning numbers are partly luck." : "Warning: the 'best' settings mostly failed on new data -- they were fitted to luck."
    }`,
  ];
  if (FOCUS) out.push("", ...(await trendFilterRound(vulcan, data, topTune.map((r) => r.combo), split, margin, run)));
  return out;
}

/** The Volatility Stop filter on higher timeframes, applied to the best MRC settings. */
async function trendFilterRound(
  vulcan: VulcanClient,
  data: Array<{ market: string; candles: Candle[] }>,
  combos: Combo[],
  split: number,
  margin: number,
  _run: (c: Combo) => Result
): Promise<string[]> {
  const mine = config.strategy.mrc;
  const vMine = config.strategy.vstop;
  // Daily candles serve both the daily and the weekly filter.
  const daily = new Map<string, Candle[]>();
  for (const { market } of data) {
    for (const n of [2000, 1000, 500]) {
      try {
        daily.set(market, closedCandles(await vulcan.getRecentCandles(market, n, "1d"), "1d"));
        break;
      } catch {
        /* try fewer */
      }
    }
  }
  const runWith = (allowFor: (market: string, candles: Candle[]) => ((i: number, side: 1 | -1) => boolean) | null) => {
    let tune = { usd: 0, n: 0 };
    let check = { usd: 0, n: 0 };
    let markets = 0;
    for (const c of combos) {
      config.strategy.mrc = { ...mine, length: c.length, innerMult: c.inner, outerMult: c.outer, stopPct: c.stop };
      const trades: BtTrade[] = [];
      for (const { market, candles } of data) {
        const allow = allowFor(market, candles);
        if (!allow) continue;
        if (c === combos[0]) markets++;
        trades.push(...backtestMarket(market, candles, "mrc", FILTERS[c.filter].min, allow));
      }
      const t = stats(trades.filter((x) => x.entryTime < split), margin);
      const k = stats(trades.filter((x) => x.entryTime >= split), margin);
      tune = { usd: tune.usd + t.usd, n: tune.n + t.n };
      check = { usd: check.usd + k.usd, n: check.n + k.n };
    }
    config.strategy.mrc = mine;
    return { tune, check, markets };
  };
  const out = [
    `TREND FILTER for MRC (${config.candleInterval}) -- the Volatility Stop on daily/weekly candles, applied to the 5 best settings above (totals across all 5, same stretch with and without):`,
  ];
  const rows: Array<{ name: string; tune: number; check: number; base: number; text: string }> = [];
  for (const tf of VSTOP_TFS)
    for (const length of VSTOP_LENGTHS)
      for (const atrFactor of VSTOP_FACTORS) {
        config.strategy.vstop = { ...vMine, timeframe: tf, length, atrFactor };
        const series = new Map<string, Array<boolean | null>>();
        for (const { market, candles } of data) {
          const d = daily.get(market);
          if (!d) continue;
          const t = vstopTrendSeriesFromBase(candles, d);
          if (t.some((x) => x !== null)) series.set(market, t);
        }
        const name = `${tf === "1d" ? "daily" : "weekly"}, length ${length}, ATR x${atrFactor}`;
        if (series.size === 0) {
          out.push(`  ${name}: not enough history on Phoenix`);
          continue;
        }
        const without = runWith((m) => (series.has(m) ? (i) => series.get(m)![i] !== null : null));
        const withF = runWith((m) => (series.has(m) ? (i, side) => series.get(m)![i] === (side === 1) : null));
        const text = `  ${name}${series.size < data.length ? ` (${series.size} of ${data.length} markets have enough history)` : ""}:\n     with filter: tuning ${money(withF.tune.usd)} (${withF.tune.n}) -> check ${money(withF.check.usd)} (${withF.check.n}) | without: tuning ${money(without.tune.usd)} -> check ${money(without.check.usd)}`;
        out.push(text);
        rows.push({ name, tune: withF.tune.usd - without.tune.usd, check: withF.check.usd - without.check.usd, base: without.check.usd, text });
      }
  config.strategy.vstop = vMine;
  if (rows.length) {
    const helpedBoth = rows.filter((r) => r.tune > 0 && r.check > 0);
    const best = [...rows].sort((a, b) => b.check - a.check)[0];
    out.push(
      `-> the filter improved BOTH stretches in ${helpedBoth.length} of ${rows.length} versions${helpedBoth.length ? ` (best on the check: ${[...helpedBoth].sort((a, b) => b.check - a.check)[0].name})` : ""}. Biggest check-period gain: ${best.name} (${money(best.check)}).`
    );
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const ivs = args.filter((a) => ["1m", "5m", "15m", "1h", "4h", "1d"].includes(a));
  const markets = args.filter((a) => !ivs.includes(a) && !a.startsWith("--")).map((a) => a.toUpperCase());
  const marginRaw = Number(process.env.BACKTEST_MARGIN_USD);
  const margin = Number.isFinite(marginRaw) && marginRaw > 0 ? marginRaw : 10;
  const vulcan = new VulcanClient();
  const blocks: string[] = [];
  for (const iv of ivs.length ? ivs : ["5m", "1h", "4h"]) {
    config.candleInterval = iv;
    blocks.push((await optimizeInterval(vulcan, markets.length ? markets : config.markets, margin)).join("\n"));
  }
  console.log(blocks.join("\n\n"));
}

main().catch((err) => {
  console.error("Optimizer failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
