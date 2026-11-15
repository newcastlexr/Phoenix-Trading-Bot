import type { Candle } from "./types.js";
import type { VulcanClient } from "./execution/vulcanClient.js";
import { config } from "./config.js";
import { closedCandles, intervalSeconds } from "./indicators/supertrend.js";
import { aggregateCandles, computeVStop, parseTimeframe, timeframeLabel, type HtfCandle } from "./indicators/vstop.js";
import { logger } from "./logger.js";

/**
 * The Volatility Stop trend filter (owner's choice): a strategy listed in
 * VSTOP_FILTER may only go long while the higher-timeframe Volatility Stop
 * is in uptrend, and only short while it's in downtrend. Like the
 * indicator's default (non-repainting) mode, only FINISHED higher-timeframe
 * candles count, so the trend changes once per higher-timeframe close and
 * a lower-timeframe wick through the line changes nothing.
 *
 * History: Phoenix only serves recent candles, while TradingView calculates
 * from years back. With a short Length the two agree after ~50 higher-
 * timeframe candles; with Length 300 the ATR takes thousands of candles to
 * settle, so the bot's trend can differ from the chart's on a few percent
 * of candles even with the most history Phoenix gives.
 */
const PHOENIX_INTERVALS = ["1d", "4h", "1h", "15m", "5m", "1m"];

/** The higher timeframe: VSTOP_TIMEFRAME, else VSTOP_TF_MULTIPLE x the strategy's candle size. */
export function vstopTimeframeSec(chartInterval: string = config.candleInterval): number {
  const v = config.strategy.vstop;
  const fixed = v.timeframe ? parseTimeframe(v.timeframe) : null;
  return fixed ?? Math.round(intervalSeconds(chartInterval) * v.tfMultiple);
}

/** "3h Volatility Stop (Length 300, ATR x3)" */
export function vstopLabel(chartInterval: string = config.candleInterval): string {
  const v = config.strategy.vstop;
  return `${timeframeLabel(vstopTimeframeSec(chartInterval))} Volatility Stop (Length ${v.length}, ATR x${v.atrFactor})`;
}

/** Fewest higher-timeframe candles the bot will judge the trend from. */
export function vstopMinBars(): number {
  return config.strategy.vstop.length + 10;
}

/** The Phoenix candle size the filter is built from, for a strategy on `chartInterval`. */
export function vstopBaseInterval(chartInterval: string = config.candleInterval): string {
  return baseIntervalFor(vstopTimeframeSec(chartInterval));
}

/** The coarsest Phoenix candle size that divides the higher timeframe (3h -> 1h, 12h -> 4h, 1w -> 1d). */
function baseIntervalFor(htfSec: number): string {
  return PHOENIX_INTERVALS.find((iv) => htfSec % intervalSeconds(iv) === 0) ?? "1m";
}

function toHtf(closed: Candle[], baseSec: number, htfSec: number): HtfCandle[] {
  return baseSec === htfSec ? closed.map((k) => ({ ...k, end: k.time + htfSec })) : aggregateCandles(closed, baseSec, htfSec);
}

export type VStopResult =
  | { ok: true; trendUp: boolean; stop: number; label: string }
  | { ok: false; reason: string };

const cache = new Map<string, { until: number; result: VStopResult }>();
let workingLimit: number | null = null;

/** The trend of the last finished higher-timeframe candle, refreshed once per higher-timeframe close. */
export async function vstopTrend(
  vulcan: VulcanClient,
  market: string,
  nowSec = Date.now() / 1000,
  chartInterval: string = config.candleInterval
): Promise<VStopResult> {
  const htfSec = vstopTimeframeSec(chartInterval);
  const key = `${market}:${htfSec}`;
  const hit = cache.get(key);
  if (hit && nowSec < hit.until) return hit.result;

  const base = baseIntervalFor(htfSec);
  const baseSec = intervalSeconds(base);
  const label = vstopLabel(chartInterval);
  const want = Math.ceil(((config.strategy.vstop.length + 400) * htfSec) / baseSec);
  // Phoenix's per-request maximum isn't documented: ask for plenty, step down if refused.
  const tries = [workingLimit ?? want, 3000, 2000, 1000, 500].filter((n, k, all) => n <= want && all.indexOf(n) === k);
  let raw: Candle[] | null = null;
  for (const n of tries) {
    try {
      raw = await vulcan.getRecentCandles(market, n, base);
      workingLimit = n;
      break;
    } catch (err) {
      logger.debug("Volatility Stop candle request refused, trying fewer", { market, limit: n, error: String(err) });
    }
  }
  let result: VStopResult;
  let until = nowSec + 600;
  if (!raw) {
    result = { ok: false, reason: `couldn't load ${base} candles for the ${label}` };
    until = nowSec + 120;
  } else {
    const htf = toHtf(closedCandles(raw, base, nowSec), baseSec, htfSec);
    if (htf.length < vstopMinBars()) {
      result = { ok: false, reason: `the ${label} needs ${vstopMinBars()}+ finished ${timeframeLabel(htfSec)} candles; Phoenix has ${htf.length}` };
    } else {
      const v = config.strategy.vstop;
      const last = computeVStop(htf, v.length, v.atrFactor).at(-1)!;
      result = { ok: true, trendUp: last.trendUp, stop: last.stop, label };
      until = htf[htf.length - 1].end + htfSec + 30; // next higher-timeframe close
    }
  }
  cache.set(key, { until, result });
  return result;
}

/**
 * For the backtest, from separately loaded candles of vstopBaseInterval()
 * (like the live bot -- e.g. daily candles for a weekly filter): the
 * filter's trend as of the close of each chart candle, null where there
 * isn't enough history yet.
 */
export function vstopTrendSeriesFromBase(
  chart: Candle[],
  baseClosed: Candle[],
  chartInterval: string = config.candleInterval,
  baseInterval?: string
): Array<boolean | null> {
  const chartSec = intervalSeconds(chartInterval);
  const htfSec = vstopTimeframeSec(chartInterval);
  const baseSec = intervalSeconds(baseInterval ?? baseIntervalFor(htfSec));
  const htf = toHtf(baseClosed, baseSec, htfSec);
  const v = config.strategy.vstop;
  const pts = computeVStop(htf, v.length, v.atrFactor);
  const trend: Array<boolean | null> = [];
  let j = 0;
  for (const k of chart) {
    const end = k.time + chartSec;
    while (j < htf.length && htf[j].end <= end) j++;
    trend.push(j >= vstopMinBars() ? pts[j - 1].trendUp : null);
  }
  return trend;
}

/**
 * For the backtest: the filter's trend as of the close of each chart
 * candle (null where there isn't enough history yet), built from the
 * chart candles themselves. Returns a reason instead when the higher
 * timeframe isn't a whole multiple of the chart's.
 */
export function vstopTrendSeries(closed: Candle[]): { trend: Array<boolean | null> } | { reason: string } {
  const chartSec = intervalSeconds(config.candleInterval);
  const htfSec = vstopTimeframeSec();
  if (htfSec < chartSec || htfSec % chartSec !== 0) {
    return { reason: `${timeframeLabel(htfSec)} isn't a whole multiple of the ${config.candleInterval} chart` };
  }
  const htf = toHtf(closed, chartSec, htfSec);
  const v = config.strategy.vstop;
  const pts = computeVStop(htf, v.length, v.atrFactor);
  const trend: Array<boolean | null> = [];
  let j = 0;
  for (const k of closed) {
    const end = k.time + chartSec;
    while (j < htf.length && htf[j].end <= end) j++;
    trend.push(j >= vstopMinBars() ? pts[j - 1].trendUp : null);
  }
  return { trend };
}
