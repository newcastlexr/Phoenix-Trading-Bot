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
import { VulcanClient } from "./execution/vulcanClient.js";
import { closedCandles, intervalSeconds as intervalSecondsOf } from "./indicators/supertrend.js";
import { config } from "./config.js";
import { mrcLabel } from "./strategy.js";
import { vstopLabel, vstopMinBars, vstopTrendSeries, vstopTimeframeSec } from "./vstopFilter.js";
import { timeframeLabel } from "./indicators/vstop.js";
import {
  backtestMarket,
  summarize,
  marginPerNotional,
  SKIP_AGAINST,
  SKIP_WEAK_HALF,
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
  const argMarkets = args.filter((a) => !/^\d+$/.test(a)).map((a) => a.toUpperCase());
  const markets = argMarkets.length ? argMarkets : config.markets;
  const strategies = (process.env.BACKTEST_STRATEGIES || "utbot,supertrend,divergence,mrc")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is BtStrategy => s === "utbot" || s === "supertrend" || s === "divergence" || s === "mrc");
  const marginRaw = Number(process.env.BACKTEST_MARGIN_USD);
  const marginUsd = Number.isFinite(marginRaw) && marginRaw > 0 ? marginRaw : 10;
  const notional = marginUsd / marginPerNotional();

  const vulcan = new VulcanClient();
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
    console.log(`No candle data loaded.\n${problems.join("\n")}`);
    process.exit(1);
  }

  const counts = data.map((d) => d.candles.length);
  const from = Math.min(...data.map((d) => d.candles[0].time));
  const to = Math.max(...data.map((d) => d.candles[d.candles.length - 1].time));
  const out: string[] = [];
  out.push(
    `BACKTEST -- ${config.candleInterval} candles, ${day(from)} to ${day(to)} (${Math.min(...counts)}${
      Math.min(...counts) === Math.max(...counts) ? "" : `-${Math.max(...counts)}`
    } candles per market, ${data.length} markets)`
  );
  out.push(
    `Every trade = $${marginUsd} of your money at ${config.risk.maxLeverage}x ($${notional.toFixed(2)} position), fees included, worst case assumed when a candle touched both stop and target.`
  );
  for (const p of problems) out.push(`  note: ${p}`);

  // Volatility Stop trend filter: its trend as of each candle's close, per market.
  const vstop = new Map<string, Array<boolean | null>>();
  let vstopProblem = "";
  for (const { market, candles } of data) {
    const r = vstopTrendSeries(candles);
    if ("reason" in r) vstopProblem = r.reason;
    else if (r.trend.some((t) => t !== null)) vstop.set(market, r.trend);
  }
  if (!vstopProblem && vstop.size === 0) {
    const htfBars = Math.floor((Math.max(...counts) * (intervalSecondsOf(config.candleInterval))) / vstopTimeframeSec());
    vstopProblem = `not enough history -- it needs ${vstopMinBars()} finished ${timeframeLabel(vstopTimeframeSec())} candles, these ${Math.max(...counts)} ${config.candleInterval} candles make about ${htfBars}`;
  }

  for (const strategy of strategies) {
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
    if (s.trades === 0) {
      out.push("  no trades");
      continue;
    }
    out.push(`  ${s.trades} trades, ${s.wins} won (${Math.round((100 * s.wins) / s.trades)}%)`);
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
    // Trend filter, compared over the same stretch (once the filter has enough history).
    if (vstopProblem) out.push(`  Trend filter, ${vstopLabel()}: ${vstopProblem}`);
    else {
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
    }
    out.push(`  Exits: ${Object.entries(s.exits).map(([k, v]) => `${v} ${k}`).join(", ")}`);
    out.push(`  By market: ${perMarket.join(", ")}`);
  }
  console.log(out.join("\n"));
}

main().catch((err) => {
  console.error("Backtest failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
