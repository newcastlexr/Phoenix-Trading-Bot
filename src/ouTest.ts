// Backtest of a mean-reversion half-life filter (Ornstein-Uhlenbeck), owner's
// request 2026-12-14: MRC and value-area trades only when the coin has been
// snapping back to its average quickly -- half-life (src/indicators/halfLife.ts)
// over the last LOOKBACK candles at or under a threshold -- vs no filter.
// Also a Kelly bet size for each version: f = (b*p - q) / b, with p the win
// rate and b the average win / average loss. Market data only; never trades.
//
// Run:  node dist/ouTest.js [MARKETS...]
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles } from "./indicators/supertrend.js";
import { halfLifeAt } from "./indicators/halfLife.js";
import { priorProfiles } from "./indicators/volumeProfile.js";
import { config, intervalFor, withInterval } from "./config.js";
import { backtestMarket, summarize, type BtTrade } from "./backtestEngine.js";
import { simulateVa } from "./vaTest.js";
import type { Candle } from "./types.js";

const MARKETS = process.argv.slice(2).filter((a) => !a.startsWith("--")).flatMap((a) => a.split(",")).filter(Boolean);
const MARGIN = 10;
// 300 candles: on a pure random walk (no pull back at all) a 100-candle fit still
// passes 'half-life <= 12' a third of the time; a 300-candle fit 1% of the time.
const LOOKBACK = Number(process.env.OU_LOOKBACK) || 300;
const LIMITS = [Infinity, 50, 25, 12, 6]; // max half-life in candles; Infinity = no filter

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) =>
  new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: config.displayTimezone });

/** Kelly fraction of the account to risk per trade (average loss = the amount risked). */
export function kelly(trades: BtTrade[]): { f: number; p: number; b: number } {
  const wins = trades.filter((t) => t.ret > 0);
  const losses = trades.filter((t) => t.ret <= 0);
  if (!wins.length || !losses.length) return { f: NaN, p: NaN, b: NaN };
  const p = wins.length / trades.length;
  const avgW = wins.reduce((a, t) => a + t.ret, 0) / wins.length;
  const avgL = -losses.reduce((a, t) => a + t.ret, 0) / losses.length;
  if (!(avgL > 0)) return { f: NaN, p, b: NaN };
  const b = avgW / avgL;
  return { f: (b * p - (1 - p)) / b, p, b };
}

const kellyText = (k: { f: number; b: number }) =>
  Number.isNaN(k.f) ? "Kelly n/a" : k.f <= 0 ? `Kelly ${(100 * k.f).toFixed(0)}% (no edge)` : `Kelly ${(100 * k.f).toFixed(1)}% (half ${(50 * k.f).toFixed(1)}%), win/loss ${k.b.toFixed(2)}`;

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
    `MEAN-REVERSION HALF-LIFE FILTER (Ornstein-Uhlenbeck): trade only when the coin's half-life over the last ${LOOKBACK} candles is at or under the limit -- how many candles it takes price to close half the gap back to its average. "none" = no filter (today). A coin with no pull back at all still passes <=50 about half the time, <=25 one time in six, <=12 almost never. $${MARGIN} per trade at ${config.risk.maxLeverage}x, fees included.`
  );
  out.push(
    `Kelly = the share of the account to risk per trade that grows it fastest, from that version's win rate and average win / average loss; most traders use half or less. Your MAX_RISK_PER_TRADE_PCT is ${config.risk.maxRiskPerTradePct}%.`
  );

  const runs: Array<{ name: string; iv: string; sim: (m: string, c: Candle[], allow: (i: number, side: 1 | -1) => boolean, from: number) => BtTrade[] }> = [
    {
      name: "MRC (your settings)",
      iv: intervalFor("mrc"),
      sim: (m, c, allow) => withInterval(intervalFor("mrc"), () => backtestMarket(m, c, "mrc", 0, allow)),
    },
    {
      name: `VALUE AREA (${intervalFor("valuearea")}, ${config.strategy.valueArea.period === "week" ? "last week's" : "yesterday's"} profile, opposite-line exit, ${config.strategy.valueArea.stopWidth * 100}% stop)`,
      iv: intervalFor("valuearea"),
      sim: (m, c, allow, from) =>
        simulateVa(m, c, priorProfiles(c, config.strategy.valueArea.period), "edge", { kind: "width", v: config.strategy.valueArea.stopWidth }, allow, from).trades,
    },
  ];

  for (const run of runs) {
    const data: Array<{ market: string; c: Candle[]; hl: number[] }> = [];
    for (const m of markets) {
      const c = await load(vulcan, m, run.iv);
      if (!c || c.length < LOOKBACK + 100) continue;
      data.push({ market: m, c, hl: c.map((_, i) => halfLifeAt(c, i, LOOKBACK)) });
    }
    out.push("");
    if (!data.length) {
      out.push(`${run.name}: no candles loaded`);
      continue;
    }
    const first = Math.max(...data.map((d) => d.c[LOOKBACK + 10].time));
    const last = Math.max(...data.map((d) => d.c[d.c.length - 1].time));
    const mid = first + (last - first) / 2;
    // How mean-reverting are these coins, typically?
    const all = data.flatMap((d) => d.hl.slice(LOOKBACK + 10)).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    const finiteShare = all.length / data.reduce((a, d) => a + d.c.length - LOOKBACK - 10, 0);
    const median = all.length ? all[Math.floor(all.length / 2)] : NaN;
    out.push(
      `${run.name}, ${run.iv} candles, ${day(first)} to ${day(last)}, ${data.length} markets. Typical half-life: ${Number.isFinite(median) ? `${median.toFixed(0)} candles` : "n/a"} (median, when there's any pull back -- ${Math.round(100 * finiteShare)}% of the time).`
    );
    const rows: Array<{ name: string; net: number; both: boolean }> = [];
    for (const lim of LIMITS) {
      const trades = data.flatMap((d) => run.sim(d.market, d.c, (i) => Number.isFinite(lim) ? d.hl[i] <= lim : true, first).filter((t) => t.entryTime >= first));
      const s = summarize(trades, MARGIN);
      const h1 = summarize(trades.filter((t) => t.entryTime < mid), MARGIN).normalUsd;
      const h2 = summarize(trades.filter((t) => t.entryTime >= mid), MARGIN).normalUsd;
      const name = Number.isFinite(lim) ? `half-life <= ${lim} candles` : "none (today)";
      rows.push({ name, net: s.normalUsd, both: h1 > 0 && h2 > 0 });
      out.push(
        `  ${name}: ${s.trades} trades, ${s.trades ? Math.round((100 * s.wins) / s.trades) : 0}% won, ${money(s.normalUsd)} (${s.trades ? money(s.normalUsd / s.trades) : "-"}/trade), worst drop ${money(s.normalWorstDropUsd)} | halves ${money(h1)} -> ${money(h2)} | ${kellyText(kelly(trades))}`
      );
    }
    const best = [...rows].sort((a, b) => b.net - a.net)[0];
    out.push(`  -> best: ${best.name} (${money(best.net)}); ${rows.filter((r) => r.both).length} of ${rows.length} made money in BOTH halves.`);
  }
  console.log(out.join("\n"));
}

if (process.argv[1]?.endsWith("ouTest.js")) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
