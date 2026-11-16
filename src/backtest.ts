// Backtest: replays the bot's strategies over real Phoenix candles and
// compares normal sizing with MACD-momentum sizing ("scale down only":
// 50-100% of normal size, depending on how strong momentum is in the
// trade's direction) and with skipping weak-momentum trades altogether.
// Reads market data only -- never touches the wallet and never places an
// order.
//
// Run in the Render Shell:   node dist/backtest.js
// Options (any order):       a number = candles per market (default 2000;
//                            falls back to 1000, then 500, if Phoenix refuses),
//                            market symbols = which markets (default MARKETS)
//   e.g.  node dist/backtest.js 2000 SOL BTC
// Uses the service's current settings (CANDLE_INTERVAL, UTBOT_*, SUPERTREND_*,
// FIB_*, RSI_*, MAX_LEVERAGE, ...). Override one for a run by putting it in
// front:  CANDLE_INTERVAL=4h node dist/backtest.js
// BACKTEST_STRATEGIES (default utbot,supertrend,divergence,mrc) picks strategies;
// BACKTEST_MARGIN_USD (default 10) is the money each trade uses.
// --summary prints two lines per strategy (used to compare candle sizes).
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles, intervalSeconds as intervalSecondsOf } from "./indicators/supertrend.js";
import { config, intervalFor } from "./config.js";
import { mrcLabel } from "./strategy.js";
import { vstopBaseInterval, vstopLabel, vstopMinBars, vstopTrendSeriesFromBase, vstopTimeframeSec } from "./vstopFilter.js";
import { timeframeLabel } from "./indicators/vstop.js";
import {
  backtestMarket,
  summarize,
  marginPerNotional,
  SKIP_AGAINST,
  SKIP_WEAK_HALF,
  stopPastLiquidation,
  type BtStrategy,
  type BtTrade,
  type BtSummary,
} from "./backtestEngine.js";
import type { Candle } from "./types.js";

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const day = (t: number) =>
  new Date(t * 1000).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: config.displayTimezone });

function settingsLabel(s: BtStrategy): string {
  const c = config.strategy;
  if (s === "utbot") {
    const one = (u: { keyValue: number; atrPeriod: number; heikinAshi: boolean }) =>
      `Key ${u.keyValue}, ATR ${u.atrPeriod}${u.heikinAshi ? ", Heikin Ashi" : ""}`;
    const b = one(c.utbotBuy);
    const sell = one(c.utbotSell);
    return b === sell ? `${b}, safety stop ${c.utbotStopAtr} ATR` : `buy copy ${b} / sell copy ${sell}, safety stop ${c.utbotStopAtr} ATR`;
  }
  if (s === "supertrend") return `ATR ${c.supertrendAtrLength} x ${c.supertrendMultiplier}, safety stop ${c.supertrendStopAtr} ATR`;
  if (s === "cipher") {
    return `VuManChu Cipher B, ${c.cipher.entry === "divergence" ? "divergence dots" : "buy/sell circles"} in, the next opposite one out, stop ${c.cipher.stopPct}%`;
  }
  if (s === "forecast") {
    const f = c.forecast;
    return `LuxAlgo Adaptive Harmonic Forecast: ${f.sines} cycles fitted to ${f.lookback} closes, refit every candle; long/short when the next forecast turn is a bottom/top within ${f.entryWithin} candles, exit on the opposite, stop ${f.stopPct}%`;
  }
  if (s === "harmonic") {
    const h = c.harmonic;
    return `XoRonX engine, ATR zigzag ${h.zzAtrMultiplier}x${h.zzAtrPeriod}; enter at the PRZ, stop at its far edge, targets ${h.target1} / ${h.target2} of AD, time limit ${h.timeLimit}x pattern length`;
  }
  if (s === "mrc") {
    return `${mrcLabel()}; enter at the outer lines, take profit at the inner lines, stop ${c.mrc.stopPct}%; needs ${2 * c.mrc.length} candles of warm-up`;
  }
  return `RSI ${c.rsiOversoldThreshold}/${c.rsiOverboughtThreshold}, stop ${config.risk.stopLossPct}%, Fib ${c.fibAnchorMode}`;
}

function verdict(s: BtSummary): string {
  if (s.trades === 0) return "no trades -- nothing to judge";
  const better = s.momentumPerFullSizeUsd > s.normalUsd;
  const caution = s.trades < 30 ? " (under 30 trades -- treat as a hint, not proof)" : "";
  return better
    ? `momentum sizing HELPED: per dollar traded it did better -- the bigger bets landed on the better trades${caution}`
    : `momentum sizing did NOT help: per dollar traded it did worse -- the bigger bets weren't the better trades${caution}`;
}

async function main() {
  const args = process.argv.slice(2);
  const limit = Number(args.find((a) => /^\d+$/.test(a)) ?? 2000);
  const summaryMode = args.includes("--summary"); // two lines per strategy, for comparing candle sizes
  const argMarkets = args.filter((a) => !/^\d+$/.test(a) && !a.startsWith("--")).map((a) => a.toUpperCase());
  const markets = argMarkets.length ? argMarkets : config.markets;
  const strategies = (process.env.BACKTEST_STRATEGIES || "utbot,supertrend,divergence,mrc,harmonic,forecast,cipher")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is BtStrategy => ["utbot", "supertrend", "divergence", "mrc", "harmonic", "forecast", "cipher"].includes(s));
  const marginRaw = Number(process.env.BACKTEST_MARGIN_USD);
  const marginUsd = Number.isFinite(marginRaw) && marginRaw > 0 ? marginRaw : 10;
  const notional = marginUsd / marginPerNotional();

  const vulcan = new VulcanClient();
  // Each strategy is tested on its own candle size (SUPERTREND_INTERVAL etc.);
  // --summary runs (comparing candle sizes) put every strategy on CANDLE_INTERVAL.
  const groups = new Map<string, BtStrategy[]>();
  for (const st of strategies) {
    const iv = summaryMode ? config.candleInterval : intervalFor(st);
    groups.set(iv, [...(groups.get(iv) ?? []), st]);
  }
  const allOut: string[] = [];
  const allSum: string[] = [];
  let anyFailed = false;
  for (const [groupInterval, groupStrategies] of groups) {
    config.candleInterval = groupInterval;
    const data: Array<{ market: string; candles: Candle[] }> = [];
    const problems: string[] = [];
    for (const market of markets) {
      try {
        // Phoenix's maximum per request isn't documented: step down if it refuses.
        let raw: Candle[] | null = null;
        let lastErr: unknown;
        for (const n of [limit, 1000, 500].filter((n, k, all) => n <= limit && all.indexOf(n) === k)) {
          try {
            raw = await vulcan.getRecentCandles(market, n);
            break;
          } catch (err) {
            lastErr = err;
          }
        }
        if (!raw) throw lastErr;
        const closed = closedCandles(raw, config.candleInterval);
        if (closed.length < 100) problems.push(`${market}: only ${closed.length} candles, skipped`);
        else data.push({ market, candles: closed });
      } catch (err) {
        problems.push(`${market}: couldn't load candles (${err instanceof Error ? err.message.split("\n")[0] : String(err)})`);
      }
    }
    if (data.length === 0) {
      allOut.push(`${config.candleInterval} candles: no candle data loaded. ${problems.join("; ")}`, "");
      allSum.push(`${config.candleInterval} candles: no candle data loaded`);
      anyFailed = true;
      continue;
    }

    const counts = data.map((d) => d.candles.length);
    const from = Math.min(...data.map((d) => d.candles[0].time));
    const to = Math.max(...data.map((d) => d.candles[d.candles.length - 1].time));
    // Show years when the stretch crosses one (4h candles reach back ~11 months).
    const yr = (t: number) => new Date(t * 1000).getUTCFullYear();
    const span = yr(from) === yr(to) ? `${day(from)} to ${day(to)}` : `${day(from)} ${yr(from)} to ${day(to)} ${yr(to)}`;
    const out: string[] = [];
    out.push(
      `BACKTEST -- ${config.candleInterval} candles, ${span} (${Math.min(...counts)}${
        Math.min(...counts) === Math.max(...counts) ? "" : `-${Math.max(...counts)}`
      } candles per market, ${data.length} markets)`
    );
    out.push(
      `Every trade = $${marginUsd} of your money at ${config.risk.maxLeverage}x ($${notional.toFixed(2)} position), fees included, worst case assumed when a candle touched both stop and target.`
    );
    for (const p of problems) out.push(`  note: ${p}`);
    const sum: string[] = [
      `${config.candleInterval} candles, ${span} (${Math.max(...counts)} candles per market, ${data.length} markets)`,
    ];

    // Volatility Stop trend filter: its trend as of each candle's close, per market,
    // built from separately loaded candles (e.g. daily for a weekly filter), like live.
    const vstop = new Map<string, Array<boolean | null>>();
    let vstopProblem = "";
    const baseIv = vstopBaseInterval();
    let mostHtf = 0;
    for (const { market, candles } of data) {
      let base: Candle[] | null = null;
      for (const n of [2000, 1000, 500]) {
        try {
          base = closedCandles(await vulcan.getRecentCandles(market, n, baseIv), baseIv);
          break;
        } catch {
          /* try fewer */
        }
      }
      if (!base) continue;
      mostHtf = Math.max(mostHtf, Math.floor((base.length * intervalSecondsOf(baseIv)) / vstopTimeframeSec()));
      const trend = vstopTrendSeriesFromBase(candles, base);
      if (trend.some((t) => t !== null)) vstop.set(market, trend);
    }
    if (vstop.size === 0) {
      vstopProblem = `not enough history -- it needs ${vstopMinBars()} finished ${timeframeLabel(vstopTimeframeSec())} candles; Phoenix's ${baseIv} history makes about ${mostHtf}`;
    }

    for (const strategy of groupStrategies) {
      const all: BtTrade[] = [];
      const perMarket: string[] = [];
      for (const { market, candles } of data) {
        const trades = backtestMarket(market, candles, strategy);
        all.push(...trades);
        if (trades.length) perMarket.push(`${market} ${money(summarize(trades, marginUsd).normalUsd)} (${trades.length})`);
      }
      const s = summarize(all, marginUsd);
      out.push("");
      out.push(`${strategy.toUpperCase()} (${settingsLabel(strategy)})`);
      const label = strategy.toUpperCase().padEnd(11);
      if (s.trades === 0) {
        out.push("  no trades");
        sum.push(`${label}no trades`);
        continue;
      }
      const extras: string[] = [];
      out.push(`  ${s.trades} trades, ${s.wins} won (${Math.round((100 * s.wins) / s.trades)}%)`);
      // Long vs short: e.g. in a falling market, are the losses all on the long side?
      const sideLine = (name: string, side: 1 | -1) => {
        const ts = all.filter((t) => t.side === side);
        if (!ts.length) return `${name} none`;
        const x = summarize(ts, marginUsd);
        return `${name} ${x.trades} trade${x.trades === 1 ? "" : "s"}, ${Math.round((100 * x.wins) / x.trades)}% won, ${money(x.normalUsd)}`;
      };
      const longs = sideLine("Longs:", 1);
      const shorts = sideLine("Shorts:", -1);
      out.push(`  ${longs}   |   ${shorts}`);
      out.push(`  Normal sizing:    ${money(s.normalUsd)}   worst drop ${money(s.normalWorstDropUsd)}`);
      out.push(
        `  Momentum sizing:  ${money(s.momentumUsd)}   worst drop ${money(s.momentumWorstDropUsd)}   average size ${Math.round(100 * s.avgMult)}%`
      );
      out.push(`  Strong-momentum trades (75%+ size): ${s.strong.n}, average ${money(s.strong.avgUsd)} each`);
      out.push(`  Weak-momentum trades (under 75%):   ${s.weak.n}, average ${money(s.weak.avgUsd)} each`);
      out.push(`  -> ${verdict(s)}`);
      // Skipping instead of shrinking: re-run with weak-momentum entries skipped
      // (a skipped trade frees the market for the next signal, as it would live).
      const skip = (minMult: number) =>
        summarize(data.flatMap(({ market, candles }) => backtestMarket(market, candles, strategy, minMult)), marginUsd);
      const against = skip(SKIP_AGAINST);
      const half = skip(SKIP_WEAK_HALF);
      const line = (label: string, x: BtSummary) =>
        `  ${label} ${x.trades} trade${x.trades === 1 ? "" : "s"}, ${x.trades ? Math.round((100 * x.wins) / x.trades) : 0}% won, ${money(x.normalUsd)}   worst drop ${money(x.normalWorstDropUsd)}`;
      out.push(line("Skip if momentum is AGAINST the trade:", against));
      out.push(line("Skip the weaker half too (under 75%): ", half));
      const best = [
        { name: "taking every trade", usd: s.normalUsd },
        { name: "skipping trades with momentum against them", usd: against.normalUsd },
        { name: "skipping the weaker half", usd: half.normalUsd },
      ].sort((a, b) => b.usd - a.usd)[0];
      out.push(`  -> at full size, most profit came from ${best.name} (${money(best.usd)})`);
      extras.push(`skip weak momentum ${money(half.normalUsd)}`);
      // MRC: the same trades with different stop sizes.
      if (strategy === "mrc") {
        const mine = config.strategy.mrc.stopPct;
        const sizes = [...new Set([2, 3, 4, 5, mine])].sort((a, b) => a - b);
        const results = sizes.map((pct) => ({
          pct,
          s: summarize(data.flatMap(({ market, candles }) => backtestMarket(market, candles, "mrc", 0, () => true, { mrcStopPct: pct })), marginUsd),
        }));
        out.push(`  Stop size (every trade, no filters):`);
        for (const { pct, s: r } of results) out.push(line(`  ${pct}% stop${pct === mine ? " (yours)" : ""}:`.padEnd(20), r));
        const top = [...results].sort((a, b) => b.s.normalUsd - a.s.normalUsd)[0];
        out.push(`  -> most profit with a ${top.pct}% stop (${money(top.s.normalUsd)})`);
        extras.push(`best stop ${top.pct}% ${money(top.s.normalUsd)}`);
      }
      // Trend filter, compared over the same stretch (once the filter has enough history).
      if (vstopProblem) {
        out.push(`  Trend filter, ${vstopLabel()}: ${vstopProblem}`);
        extras.push("trend filter: not enough history");
      } else {
        const run = (useFilter: boolean) =>
          summarize(
            data
              .filter(({ market }) => vstop.has(market))
              .flatMap(({ market, candles }) => {
                const t = vstop.get(market)!;
                return backtestMarket(market, candles, strategy, 0, (i, side) => t[i] !== null && (!useFilter || t[i] === (side === 1)));
              }),
            marginUsd
          );
        const firstTime = Math.min(
          ...data.filter(({ market }) => vstop.has(market)).map(({ market, candles }) => candles[vstop.get(market)!.findIndex((t) => t !== null)].time)
        );
        const without = run(false);
        const withF = run(true);
        out.push(`  Trend filter, ${vstopLabel()} -- from ${day(firstTime)} on, once it has enough history${vstop.size < data.length ? ` (${vstop.size} of ${data.length} markets)` : ""}:`);
        out.push(line("  without the filter:", without));
        out.push(line("  with the filter:   ", withF));
        out.push(
          `  -> the filter ${withF.normalUsd > without.normalUsd ? "HELPED" : "did NOT help"} (${money(withF.normalUsd - without.normalUsd)})${without.trades < 30 ? " (under 30 trades -- a hint, not proof)" : ""}`
        );
        extras.push(`trend filter ${money(withF.normalUsd)} vs ${money(without.normalUsd)} without (from ${day(firstTime)})`);

        // VSTOP_EXIT: ride the Volatility Stop instead of the strategy's own exits.
        if ((config.strategy.vstop.exit as string[]).includes(strategy)) {
          const mine = config.strategy.vstop.exitStopPct;
          const tpPct = config.strategy.vstop.exitTpPct;
          const ride = (pct: number) =>
            data
              .filter(({ market }) => vstop.has(market))
              .flatMap(({ market, candles }) => {
                const t = vstop.get(market)!;
                return backtestMarket(market, candles, strategy, 0, (i) => t[i] !== null, { vstopExit: { trend: t, stopPct: pct, ...(tpPct > 0 ? { tpPct, tpFraction: 1 } : {}) } });
              });
          const hold = (ts: BtTrade[]) => {
            const done = ts.filter((t) => t.exit !== "still open");
            if (!done.length) return "";
            const avgH = done.reduce((a, t) => a + (t.exitTime - t.entryTime), 0) / done.length / 3600;
            return `, average hold ${avgH >= 48 ? `${(avgH / 24).toFixed(1)} days` : `${avgH.toFixed(0)} hours`}`;
          };
          const sizes = [...new Set([4, 6, 8, mine])].sort((a, b) => a - b);
          out.push(`  Riding the ${vstopLabel()} instead of ${strategy}'s own exits (VSTOP_EXIT) -- enter on the ${strategy} flip WITH its trend, exit on a finished candle closing past the line${tpPct > 0 ? ` or at the +${tpPct}% take-profit` : ""}:`);
          const results: Array<{ pct: number; s: BtSummary }> = [];
          for (const pct of sizes) {
            const name = `  ${pct}% stop${pct === mine ? " (yours)" : ""}:`.padEnd(20);
            if (stopPastLiquidation(1, 1 - pct / 100)) {
              out.push(`  ${name} past liquidation at ${config.risk.maxLeverage}x -- the stop would never get the chance`);
              continue;
            }
            const ts = ride(pct);
            const r = summarize(ts, marginUsd);
            results.push({ pct, s: r });
            out.push(`${line(name, r)}${hold(ts)}`);
            if (pct === mine) {
              const ex = Object.entries(r.exits).map(([k, v]) => `${v} ${k}`).join(", ");
              if (ex) out.push(`      exits: ${ex}`);
            }
          }
          out.push(line(`  ${strategy}'s own exits, filter on entries:`, withF));
          const top = [...results].sort((a, b) => b.s.normalUsd - a.s.normalUsd)[0];
          if (top) {
            out.push(
              `  -> riding the line ${top.s.normalUsd > withF.normalUsd ? "BEAT" : "did NOT beat"} ${strategy}'s own exits (best: ${top.pct}% stop, ${money(top.s.normalUsd)} vs ${money(withF.normalUsd)})${top.s.trades < 30 ? " (under 30 trades -- a hint, not proof)" : ""}`
            );
            const mineR = results.find((x) => x.pct === mine);
            extras.push(`riding the line ${mineR ? money(mineR.s.normalUsd) : "n/a"} (${mine}% stop)`);
          }
        }
      }
      sum.push(`${label}${s.trades} trades, ${Math.round((100 * s.wins) / s.trades)}% won, ${money(s.normalUsd)} (worst drop ${money(s.normalWorstDropUsd)})`);
      sum.push(`${" ".repeat(11)}${longs} | ${shorts}`);
      sum.push(`${" ".repeat(11)}${extras.join(" | ")}`);
      out.push(`  Exits: ${Object.entries(s.exits).map(([k, v]) => `${v} ${k}`).join(", ")}`);
      out.push(`  By market: ${perMarket.join(", ")}`);
    }

    allOut.push(...out, "");
    allSum.push(...sum);
  }
  console.log((summaryMode ? allSum : allOut).join("\n").trim());
  if (anyFailed && allOut.length <= 2) process.exit(1);

}

main().catch((err) => {
  console.error("Backtest failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
