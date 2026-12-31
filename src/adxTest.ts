// Owner's question (2026-12-31): does value area do well in choppy markets
// and get hit when a ticker makes a big move? Checks every closed value-area
// and MRC trade in the journal against the ticker's ADX (trend strength,
// indicators/adx.ts) at the moment it entered -- on the strategy's own candles
// (value area 1h) and on 4h for the bigger picture -- and whether the trade
// went WITH or AGAINST the trend's direction (+DI vs -DI). Then: what each
// strategy would have made skipping entries above each ADX level.
// Uses real trades and Phoenix candles; never trades.
//
// Run:  node dist/adxTest.js
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles } from "./indicators/supertrend.js";
import { computeAdx, type AdxSeries } from "./indicators/adx.js";
import { config, intervalFor } from "./config.js";
import { journalSnapshot, type JTrade } from "./journal.js";
import type { Candle } from "./types.js";

const STRATS = (process.env.ADX_TEST_STRATEGIES || "valuearea,mrc").split(",");
const SECS: Record<string, number> = { "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 };
const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;

interface Row {
  t: JTrade;
  adx: number;
  withTrend: boolean; // trade side matches +DI/-DI
  adx4: number;
  with4: boolean;
}

function at(c: Candle[], s: AdxSeries, iv: string, openedAt: number): { adx: number; up: boolean } | null {
  // the last candle that had finished when the trade opened
  const sec = SECS[iv] ?? 3600;
  let i = -1;
  for (let k = c.length - 1; k >= 0; k--) {
    if (c[k].time + sec <= openedAt) {
      i = k;
      break;
    }
  }
  if (i < 0 || !Number.isFinite(s.adx[i])) return null;
  return { adx: s.adx[i], up: s.plusDi[i] >= s.minusDi[i] };
}

function bucketLines(rows: Row[], get: (r: Row) => number, label: string): string[] {
  const edges = [0, 20, 25, 30, 40, 101];
  const names = ["under 20 (choppy)", "20-25", "25-30", "30-40", "40+ (strong trend)"];
  const out = [`  by ${label}:`];
  for (let b = 0; b < names.length; b++) {
    const g = rows.filter((r) => get(r) >= edges[b] && get(r) < edges[b + 1]);
    if (!g.length) continue;
    const pnl = g.reduce((a, r) => a + (r.t.pnlUsd ?? 0), 0);
    const won = g.filter((r) => (r.t.pnlUsd ?? 0) > 0).length;
    out.push(`    ADX ${names[b]}: ${g.length} trades, ${Math.round((100 * won) / g.length)}% won, ${money(pnl)} (${money(pnl / g.length)} per trade)`);
  }
  return out;
}

async function main() {
  const vulcan = new VulcanClient();
  const trades = journalSnapshot().trades.filter((t) => t.closedAt && typeof t.pnlUsd === "number" && STRATS.includes(t.strategy));
  const out: string[] = [];
  const cache = new Map<string, { c: Candle[]; s: AdxSeries }>();
  const load = async (m: string, iv: string) => {
    const k = `${m}:${iv}`;
    if (!cache.has(k)) {
      let c: Candle[] = [];
      for (const n of [3000, 2000, 1000, 500]) {
        try {
          c = closedCandles(await vulcan.getRecentCandles(m, n, iv), iv);
          break;
        } catch {
          /* fewer */
        }
      }
      cache.set(k, { c, s: computeAdx(c) });
    }
    return cache.get(k)!;
  };

  out.push(
    `ADX CHECK -- every closed trade of ${STRATS.join(", ")} in your journal, against the ticker's ADX (trend strength: under 20 = choppy, over 25 = trending, over 40 = strong trend) when it entered. "With trend" = a long while buyers led (+DI over -DI) or a short while sellers led.`
  );
  for (const strat of STRATS) {
    const iv = intervalFor(strat);
    const rows: Row[] = [];
    let missing = 0;
    for (const t of trades.filter((x) => x.strategy === strat)) {
      const a = await load(t.market, iv);
      const b = await load(t.market, "4h");
      const x = at(a.c, a.s, iv, t.openedAt);
      const y = at(b.c, b.s, "4h", t.openedAt);
      if (!x || !y) {
        missing++;
        continue;
      }
      const long = t.side === "long";
      rows.push({ t, adx: x.adx, withTrend: x.up === long, adx4: y.adx, with4: y.up === long });
    }
    if (!rows.length) {
      out.push("", `${strat}: no trades with enough candle history.`);
      continue;
    }
    const total = rows.reduce((a, r) => a + (r.t.pnlUsd ?? 0), 0);
    out.push("", `${strat.toUpperCase()} (${iv} candles): ${rows.length} trades, ${money(total)}${missing ? ` (${missing} left out: not enough candle history)` : ""}`);
    out.push(...bucketLines(rows, (r) => r.adx, `ADX on ${iv} at entry`));
    if (iv !== "4h") out.push(...bucketLines(rows, (r) => r.adx4, "ADX on 4h at entry"));
    // with vs against the trend, only where there is a trend (ADX >= 25)
    const views = [
      [iv, (r: Row) => r.adx, (r: Row) => r.withTrend],
      ["4h", (r: Row) => r.adx4, (r: Row) => r.with4],
    ] as const;
    for (const [lbl, adxOf, withOf] of views.slice(0, iv === "4h" ? 1 : 2)) {
      const tr = rows.filter((r) => adxOf(r) >= 25);
      const w = tr.filter((r) => withOf(r));
      const ag = tr.filter((r) => !withOf(r));
      const f = (g: Row[]) =>
        g.length ? `${g.length} trades, ${Math.round((100 * g.filter((r) => (r.t.pnlUsd ?? 0) > 0).length) / g.length)}% won, ${money(g.reduce((a, r) => a + (r.t.pnlUsd ?? 0), 0))}` : "none";
      out.push(`  trending on ${lbl} (ADX 25+): WITH the trend ${f(w)} | AGAINST it ${f(ag)}`);
    }
    // what-if filters
    out.push("  what-if (skip entries when...):");
    for (const lvl of [20, 25, 30, 40]) {
      for (const [lbl, adxOf] of views.slice(0, iv === "4h" ? 1 : 2)) {
        const kept = rows.filter((r) => adxOf(r) < lvl);
        const k = kept.reduce((a, r) => a + (r.t.pnlUsd ?? 0), 0);
        out.push(`    ${lbl} ADX ${lvl}+: keeps ${kept.length} of ${rows.length} trades, ${money(k)} (vs ${money(total)})`);
      }
      const kept = rows.filter((r) => !(r.adx >= lvl && !r.withTrend));
      const k = kept.reduce((a, r) => a + (r.t.pnlUsd ?? 0), 0);
      out.push(`    ${iv} ADX ${lvl}+ AND against the trend: keeps ${kept.length} of ${rows.length}, ${money(k)}`);
    }
  }
  out.push("", "Small samples: treat any one line with under ~20 trades as a hint, not proof.");
  console.log(out.join("\n"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
