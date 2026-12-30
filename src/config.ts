import "dotenv/config";

function numEnv(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`Env var ${name} is not a number: ${v}`);
  return n;
}

// `??` only falls back on undefined/null, not on an empty string -- and a
// blank line in .env (e.g. "VULCAN_BIN=") loads as "", not undefined. Every
// optional string env var needs this, not `??`, or a deliberately-blank
// line silently becomes an empty-string value instead of the fallback.
function strEnv(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

export type TradingMode = "paper" | "live";

function modeEnv(): TradingMode {
  const raw = process.env.TRADING_MODE;
  const v = (raw === undefined || raw === "" ? "paper" : raw).trim().toLowerCase();
  if (v !== "paper" && v !== "live") {
    throw new Error(`TRADING_MODE must be "paper" or "live", got: ${v}`);
  }
  return v;
}

export const config = {
  // "paper" (default, no wallet needed, simulated against live prices) or
  // "live" (real funds -- requires VULCAN_WALLET_NAME + VULCAN_WALLET_PASSWORD).
  mode: modeEnv(),

  // Path to the vulcan binary. Defaults to just "vulcan", assuming it's on
  // PATH (the installer's default: ~/.local/bin/vulcan, or wherever `cargo
  // install` put it). Override if it's installed somewhere else.
  vulcanBin: strEnv("VULCAN_BIN", "vulcan"),

  // Only used when mode = "live". The wallet must already exist (`vulcan
  // wallet create --name <name>`) and be funded. Never put the password in
  // this file if you can avoid it -- export it in your shell instead so it
  // doesn't end up committed or logged:
  //   export VULCAN_WALLET_PASSWORD=...
  walletName: strEnv("VULCAN_WALLET_NAME", ""),

  // Phoenix Perpetuals markets, using Vulcan's symbol format: bare uppercase
  // tickers, no "-PERP" suffix (e.g. "SOL", not "SOL-PERP"). Verified against
  // docs.phoenix.trade's agent runtime contract, not guessed.
  markets: strEnv("MARKETS", "SOL")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    // a stray comma ("AMD,,HOOD" or a trailing ",") used to add a blank market that failed every minute
    .filter((s, i, all) => s !== "" && all.indexOf(s) === i),

  // Candle timeframe used for signal evaluation. Must be one of Vulcan's
  // enumerated intervals: 1m, 5m, 15m, 1h, 4h, 1d.
  candleInterval: strEnv("CANDLE_INTERVAL", "15m"),
  // Optional candle size per strategy (DIVERGENCE_INTERVAL, SUPERTREND_INTERVAL,
  // UTBOT_INTERVAL, MRC_INTERVAL); unset = CANDLE_INTERVAL. E.g. Supertrend on
  // 4h while MRC and divergence stay on 5m.
  strategyIntervals: {
    divergence: strEnv("DIVERGENCE_INTERVAL", ""),
    supertrend: strEnv("SUPERTREND_INTERVAL", ""),
    utbot: strEnv("UTBOT_INTERVAL", ""),
    mrc: strEnv("MRC_INTERVAL", ""),
    harmonic: strEnv("HARMONIC_INTERVAL", ""),
    forecast: strEnv("FORECAST_INTERVAL", ""),
    cipher: strEnv("CIPHER_INTERVAL", ""),
    // Value-area range: 1h unless set (the backtest's best candle size).
    valuearea: strEnv("VA_INTERVAL", "1h"),
    // Supertrend pullback: 1h unless set (the backtest's best candle size).
    stpullback: strEnv("STPB_INTERVAL", "1h"),
    // Cipher B + EMA pullback: 4h unless set (the backtest's better candle
    // size). 12h is allowed here only: Phoenix has no 12h candles, so the bot
    // builds them from 4h ones (00:00 / 12:00 UTC, like TradingView).
    cipherema: strEnv("CEMA_INTERVAL", "4h"),
  } as Record<string, string>,
  candleLookback: numEnv("CANDLE_LOOKBACK", 200),
  // Timezone for the candle times quoted in decision logs / Discord, so a
  // signal can be found on your own chart.
  displayTimezone: strEnv("DISPLAY_TIMEZONE", "America/New_York"),

  strategy: {
    // Which entry strategies run, checked in this order for a market with no
    // position: comma-separated from divergence, supertrend, utbot, mrc (e.g.
    // "utbot" or "supertrend,mrc"). "both" = divergence,supertrend.
    strategies: parseStrategies(strEnv("STRATEGY", "divergence")),
    // Supertrend inputs (TradingView defaults: ATR length 10, multiplier 3).
    supertrendAtrLength: numEnv("SUPERTREND_ATR_LENGTH", 10),
    supertrendMultiplier: numEnv("SUPERTREND_MULTIPLIER", 3),
    // Safety stop distance PAST the Supertrend line, in ATRs. The trade
    // normally exits on the flip (a finished candle closing through the
    // line); a stop exactly on the line would fire on any wick through it
    // first. This stop only catches crashes / the bot being down.
    supertrendStopAtr: numEnv("SUPERTREND_STOP_ATR", 1),
    // UT Bot Alerts, run as two copies: the BUY copy's Buy signals open
    // longs (and close shorts), the SELL copy's Sell signals open shorts
    // (and close longs). Each falls back to the shared UTBOT_* value, then
    // the script defaults (Key Value 1, ATR Period 10, Heikin Ashi off) --
    // so with only UTBOT_* set, both copies are the same indicator.
    utbotBuy: utbotSettings("BUY"),
    utbotSell: utbotSettings("SELL"),
    // Safety stop past the trailing line, in ATRs of the copy that signalled.
    utbotStopAtr: numEnv("UTBOT_STOP_ATR", 1),
    // Extra confluence filter on the entry signal itself: a bullish
    // divergence only triggers a trade if RSI was actually oversold (below
    // this) at the pivot, and a bearish divergence only triggers one if
    // RSI was actually overbought (above this) at the pivot. A divergence
    // that forms without RSI reaching either extreme is weaker and gets
    // held instead of traded. Classic thresholds: 30 / 70.
    rsiOversoldThreshold: numEnv("RSI_OVERSOLD_THRESHOLD", 30),
    rsiOverboughtThreshold: numEnv("RSI_OVERBOUGHT_THRESHOLD", 70),
    // Take-profit Fib: the 0 is the lowest low within this many recent
    // candles (owner's rule: "within 14-21 candles"); the 1 is the most
    // recent swing high before that low (mirrored for shorts).
    fibLookbackCandles: numEnv("FIB_LOOKBACK_CANDLES", 21),
    // How the take-profit Fib's 0 and 1 are placed: "retest" (the owner's
    // ChartPrime "Fibonacci Sequence Swing" method -- 1 at the most-retested
    // level) or "peak" (1 at the last swing high before the low, using
    // FIB_LOOKBACK_CANDLES). See strategy.ts drawTakeProfitFib.
    fibAnchorMode: strEnv("FIB_ANCHOR_MODE", "retest") === "peak" ? ("peak" as const) : ("retest" as const),
    // "retest" mode: candles a high/low must top to start a swing (the
    // indicator's ZigZag Depth). Needs CANDLE_LOOKBACK >= this to see it all.
    fibSwingDepth: numEnv("FIB_SWING_DEPTH", 150),
    // The two take-profit levels, as the chart's negative Fib levels: 0.618
    // = the -0.618 line (1.618 of the swing from the 0), 1.618 = the -1.618
    // line (2.618). Owner's choice, 2026-11-14 (was -0.382 / -1.272).
    fibTp1: numEnv("FIB_TP1", 0.618),
    fibTp2: numEnv("FIB_TP2", 1.618),
    // Mean Reversion Channel (fareidzulkifli). Defaults = the owner's chart
    // settings (the script's own defaults are hlc3 and outer 2.415).
    // Long when price touches the lower outer (white) line S2, short at the
    // upper one R2; take profit at the inner line on the same side (S1 /
    // R1); fixed stop MRC_STOP_PCT from entry.
    mrc: {
      source: oneOf(strEnv("MRC_SOURCE", "hl2").toLowerCase(), ["open", "high", "low", "close", "hl2", "hlc3", "ohlc4"] as const, "hl2"),
      filter: oneOf(
        strEnv("MRC_FILTER", "SuperSmoother"),
        ["SuperSmoother", "Ehlers EMA", "Gaussian", "Butterworth", "BandStop", "SMA", "EMA", "RMA"] as const,
        "SuperSmoother"
      ),
      length: numEnv("MRC_LENGTH", 200),
      innerMult: numEnv("MRC_INNER_MULT", 1),
      outerMult: numEnv("MRC_OUTER_MULT", 2.5),
      stopPct: numEnv("MRC_STOP_PCT", 5),
    },
    // Volatility Stop (TradingView "Volatility Stop MTF") as a TREND FILTER:
    // listed strategies may only go long while the higher-timeframe stop is
    // in uptrend, and only short while it's in downtrend. The trend changes
    // only when a finished higher-timeframe candle closes through the line
    // (breaches inside the candle are ignored). Filters entries only.
    // VSTOP_FILTER: "all", a list like "mrc,divergence", or empty/off.
    // Defaults = the owner's chart: close, Length 300, ATR factor 3, 3x the
    // chart timeframe (VSTOP_TIMEFRAME, e.g. "4h", overrides the multiple).
    vstop: {
      filter: parseFilterStrategies(strEnv("VSTOP_FILTER", "")),
      length: numEnv("VSTOP_LENGTH", 300),
      atrFactor: numEnv("VSTOP_ATR_FACTOR", 3),
      tfMultiple: numEnv("VSTOP_TF_MULTIPLE", 3),
      timeframe: strEnv("VSTOP_TIMEFRAME", ""),
      // Trend strategies (supertrend / utbot / forecast) listed here ride the
      // Volatility Stop instead of their own exits (owner's rule, 2026-11-14):
      // enter on the strategy's flip in the filter's direction, then hold
      // until a FINISHED higher-timeframe candle closes past the line. Their
      // own flips no longer close the trade; a fixed stop
      // VSTOP_EXIT_STOP_PCT% from entry replaces their ATR safety stop.
      exit: parseFilterStrategies(strEnv("VSTOP_EXIT", "")).filter((x) => x === "supertrend" || x === "utbot" || x === "forecast"),
      exitStopPct: numEnv("VSTOP_EXIT_STOP_PCT", 8),
      // Optional take-profit for those trades: the whole position closes
      // this % from entry (a real order on Phoenix); 0 = off, ride the line.
      // After it fills, the next flip WITH the trend opens a new trade.
      exitTpPct: numEnv("VSTOP_EXIT_TP_PCT", 0),
    },
    // Harmonic XABCD patterns, found by the XoRonX "Harmonic Pattern Finder
    // V3" engine (src/indicators/hpf.ts, its default settings). When it shows
    // an EMERGING pattern (X-A-B-C done, D's zone -- the PRZ -- drawn ahead),
    // the bot trades the reversal the moment price reaches the zone. Stop:
    // the zone's far edge (the script's "PRZ stop"). Targets: fractions of
    // the A-to-D move from the entry (the owner's reees settings). Closed if
    // still open after HARMONIC_TIME_LIMIT pattern lengths (X to D).
    harmonic: {
      patterns: strEnv("HARMONIC_PATTERNS", "Bat,Butterfly,Shark,Cypher,Crab,Deep Crab,Gartley")
        .split(",")
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean),
      zzAtrMultiplier: numEnv("HARMONIC_ZZ_ATR_MULT", 2.0),
      zzAtrPeriod: numEnv("HARMONIC_ZZ_ATR_PERIOD", 50),
      zzMaxPeriod: numEnv("HARMONIC_ZZ_MAX_PERIOD", 10),
      zzMinPeriod: numEnv("HARMONIC_ZZ_MIN_PERIOD", 3),
      barsAnalyzed: numEnv("HARMONIC_BARS_PER_PATTERN", 300),
      slackRange: numEnv("HARMONIC_SLACK_RANGE", 0.05),
      slackSingular: numEnv("HARMONIC_SLACK_SINGLE", 0.1),
      puristPrz: strEnv("HARMONIC_PURIST_PRZ", "false").toLowerCase() === "true",
      oneAhead: strEnv("HARMONIC_ONE_AHEAD", "false").toLowerCase() === "true",
      target1: numEnv("HARMONIC_TARGET1", 0.618),
      target2: numEnv("HARMONIC_TARGET2", 1.272),
      timeLimit: numEnv("HARMONIC_TIME_LIMIT", 3),
    },
    // LuxAlgo "Adaptive Harmonic Forecast" (src/indicators/forecast.ts): fits
    // the strongest price cycles to the last FORECAST_LOOKBACK closes and
    // extends them FORECAST_BARS ahead. Rule (the indicator has none): long
    // when the forecast's next turning point is a BOTTOM within
    // FORECAST_ENTRY_WITHIN candles, short when it's a TOP; exit (and
    // reverse) when a fresh forecast says the opposite; safety stop
    // FORECAST_STOP_PCT from entry. Refit on every finished candle.
    // VuManChu Cipher B (owner's choice, 2026-11-16, from the backtest:
    // 15m circles, exit on the opposite signal, with the trend filter).
    // CIPHER_ENTRY: circles (buy/sell circles) or divergence (divergence
    // dots); exits on the next opposite signal of the same kind; fixed stop.
    cipher: {
      entry: (strEnv("CIPHER_ENTRY", "circles").toLowerCase() === "divergence" ? "divergence" : "circles") as "circles" | "divergence",
      stopPct: numEnv("CIPHER_STOP_PCT", 5),
    },
    // Value-area range (owner's AAVP idea, 2026-12-09). Levels: the previous
    // finished day's (VA_PERIOD=week: week's) volume profile. A candle that
    // closes back inside the value area after closing below the low line arms
    // a long at the low line (above the high line: a short at the high line);
    // entry when price reaches that line, take-profit at the opposite line,
    // stop VA_STOP_WIDTH x the value area's width past the line. A close
    // outside cancels it; one trade per re-entry.
    valueArea: {
      period: (strEnv("VA_PERIOD", "day").toLowerCase() === "week" ? "week" : "day") as "day" | "week",
      stopWidth: numEnv("VA_STOP_WIDTH", 0.5),
    },
    // Supertrend pullback (owner's Fib idea, 2026-12-10). After a finished
    // candle closes through the Supertrend line (SUPERTREND_ATR_LENGTH /
    // SUPERTREND_MULTIPLIER), measure the swing -- stretches of closes
    // above/below the STPB_SWING_SMA -- and enter when price pulls back to
    // the STPB_ENTRY Fib level (0.5); stop at STPB_STOP (0.886), take-profit
    // at the -STPB_TP extension (-0.618). Waits STPB_WAIT candles (24) or
    // until an opposite flip. Always behind the Volatility Stop trend filter.
    stPullback: {
      swingSma: Math.max(2, Math.round(numEnv("STPB_SWING_SMA", 36))),
      entry: numEnv("STPB_ENTRY", 0.5),
      stop: numEnv("STPB_STOP", 0.886),
      tp: numEnv("STPB_TP", 0.618),
      wait: Math.max(1, Math.round(numEnv("STPB_WAIT", 24))),
      // Don't chase: skip if price has already run past the entry level by more
      // than this share of the room between the level and the stop (the backtest
      // fills at the level; live, a spike between checks once filled PANW with
      // 3% of the stop room left -- 2026-12-19).
      maxChase: numEnv("STPB_MAX_CHASE", 0.25),
    },
    // Cipher B + 50/200 EMA pullback (owner's strategy, 2026-12-30). Long when
    // price is above the 200 EMA, a candle reaches down to the 50 EMA, Cipher
    // B's money flow is green and the WaveTrend is below zero (short
    // mirrored). Stop at the swing (lowest low / highest high of the last
    // CEMA_SWING_LOOKBACK candles), take-profit CEMA_RR x the risk. Skips
    // setups whose stop is more than CEMA_MAX_STOP_PCT away.
    cipherEma: {
      fast: Math.max(2, Math.round(numEnv("CEMA_FAST", 50))),
      slow: Math.max(3, Math.round(numEnv("CEMA_SLOW", 200))),
      swingLookback: Math.max(2, Math.round(numEnv("CEMA_SWING_LOOKBACK", 10))),
      rr: numEnv("CEMA_RR", 2),
      maxStopPct: numEnv("CEMA_MAX_STOP_PCT", 15),
      minStopPct: numEnv("CEMA_MIN_STOP_PCT", 0.3),
    },
    forecast: {
      lookback: numEnv("FORECAST_LOOKBACK", 100),
      sines: numEnv("FORECAST_SINES", 5),
      minPeriod: numEnv("FORECAST_MIN_PERIOD", 10),
      bars: numEnv("FORECAST_BARS", 50),
      entryWithin: numEnv("FORECAST_ENTRY_WITHIN", 3),
      stopPct: numEnv("FORECAST_STOP_PCT", 3),
    },
    // Momentum filter (MACD 12/26/9): listed strategies skip entries whose
    // MACD momentum is weak -- the backtest's "skip" lines, live. Level
    // "half" (default) skips momentum weaker than half of the last 200
    // candles or against the trade; "against" only skips momentum against it.
    // MOMENTUM_SKIP: "all", a list like "mrc", or empty/off (default).
    momentum: {
      skip: parseFilterStrategies(strEnv("MOMENTUM_SKIP", "")),
      level: strEnv("MOMENTUM_SKIP_LEVEL", "half").toLowerCase() === "against" ? ("against" as const) : ("half" as const),
    },
  },

  // Isolated margin caps a position's risk to its own posted collateral
  // instead of the whole account -- on by default per your own choice.
  // Live-only: verified against real `vulcan trade market-buy/sell --help`
  // output that --isolated/--collateral exist there, and against real
  // `vulcan paper buy --help` output that paper mode has neither flag, so
  // paper trades can't actually simulate isolated vs. cross margin.
  isolatedMargin: strEnv("ISOLATED_MARGIN", "true").trim().toLowerCase() !== "false",
  // LIMIT_ENTRIES=true: value-area and Supertrend-pullback entries rest as
  // limit orders at their line instead of a market order when price gets
  // there (maker fee, fills at the line or better). Off by default.
  limitEntries: strEnv("LIMIT_ENTRIES", "false").trim().toLowerCase() === "true",

  risk: {
    // % of account equity risked on a single trade (position size is
    // derived from this and the stop-loss distance -- see risk/riskManager.ts)
    maxRiskPerTradePct: numEnv("MAX_RISK_PER_TRADE_PCT", 25),
    maxConcurrentPositions: numEnv("MAX_CONCURRENT_POSITIONS", 3),
    maxTotalExposurePct: numEnv("MAX_TOTAL_EXPOSURE_PCT", 80),
    maxSingleAssetExposurePct: numEnv("MAX_SINGLE_ASSET_EXPOSURE_PCT", 75),
    // Rolling 24h drawdown that halts new position entries.
    dailyDrawdownHaltPct: numEnv("DAILY_DRAWDOWN_HALT_PCT", 90),
    stopLossPct: numEnv("STOP_LOSS_PCT", 2.5),
    // Position notional / equity. Phoenix Perpetuals sets leverage via
    // market-level leverage tiers rather than a single per-order dial --
    // this cap is enforced bot-side in riskManager.ts as a sanity check on
    // top of whatever the market's own tiers allow, not a value sent to vulcan.
    maxLeverage: numEnv("MAX_LEVERAGE", 5),
    // If the funding rate on an open position's side moves against it by at
    // least this many basis points (per 8h period), the thesis is treated as
    // weakened and the position exits early, per the original trading rules.
    fundingRateExitBps: numEnv("FUNDING_RATE_EXIT_BPS", 10),
    // At the first (nearer) Fib extension target, the bot recovers the real
    // collateral committed (not the full leveraged notional) plus this %
    // share of the profit earned so far -- e.g. with $1,000 collateral at
    // 4x and price up 10% (profit = $400), 50 means it pulls back
    // 1000 + 0.50*400 = $1,200 and lets the remaining $200 of profit ride
    // (in tokens, not locked-in cash) to the farther Fib extension target.
    profitShareAtPartialPct: numEnv("PROFIT_SHARE_AT_PARTIAL_PCT", 50),
    // Skip a trade when the caps leave less than this much room (USD
    // notional). Without it, the last markets checked in a busy cycle got
    // whatever scraps were left under the total-exposure cap: live LIT
    // $0.69 and MON $0.07 positions, all fees and no upside.
    minTradeUsd: numEnv("MIN_TRADE_USD", 5),
    // Extra margin posted on top of position / MAX_LEVERAGE, as % of the
    // position. At a market's max leverage the margin posted is exactly the
    // minimum, and the trading fee + fill slippage come out of it at once:
    // a live 5x MON short was rejected (needed $85.32, had $85.37 -> $85.23
    // after costs). 1% covers the 0.035% fee plus slippage.
    collateralBufferPct: numEnv("COLLATERAL_BUFFER_PCT", 1),
  },

  sentiment: {
    enabled: Boolean(process.env.X_API_BEARER_TOKEN),
    bearerToken: process.env.X_API_BEARER_TOKEN ?? "",
  },

  // Optional: posts a message to this Discord webhook URL whenever the bot
  // opens a position, takes a partial/final profit, closes one itself, or
  // notices (via reconciliation) that a position vanished on its own --
  // e.g. a native on-chain stop-loss firing in live mode, which no other
  // code path here would otherwise announce. Leave unset to disable --
  // notify/discord.ts always no-ops quietly and never throws into the
  // trading loop if this is blank or the webhook is down.
  discordWebhookUrl: strEnv("DISCORD_WEBHOOK_URL", ""),

  // How often the main loop re-evaluates markets and open positions.
  loopIntervalMs: numEnv("LOOP_INTERVAL_MS", 60_000),

  // Paper-mode starting balance, only used the first time `vulcan paper
  // init` is run (see execution/vulcanClient.ts ensureReady()).
  paperStartingBalanceUsd: numEnv("PAPER_STARTING_BALANCE_USD", 10_000),
};

if (config.mode === "live" && !config.walletName) {
  throw new Error(
    "TRADING_MODE=live requires VULCAN_WALLET_NAME to be set (the wallet must already exist -- run `vulcan wallet create --name <name>` first)."
  );
}

function oneOf<T extends string>(value: string, allowed: readonly T[], fallback: T): T {
  // Case-insensitive, so "supersmoother" or "HL2" in Render still match.
  return allowed.find((a) => a.toLowerCase() === value.toLowerCase()) ?? fallback;
}

function parseFilterStrategies(raw: string): Array<"divergence" | "supertrend" | "utbot" | "mrc" | "harmonic" | "forecast" | "cipher" | "valuearea" | "stpullback" | "cipherema"> {
  const v = raw.trim().toLowerCase();
  if (v === "" || v === "off" || v === "false" || v === "none") return [];
  if (v === "all" || v === "on" || v === "true") return ["divergence", "supertrend", "utbot", "mrc", "harmonic", "forecast", "cipher", "valuearea", "stpullback", "cipherema"];
  const known = ["divergence", "supertrend", "utbot", "mrc", "harmonic", "forecast", "cipher", "valuearea", "stpullback", "cipherema"] as const;
  return [...new Set(v.split(",").map((x) => x.trim()).filter((x): x is (typeof known)[number] => (known as readonly string[]).includes(x)))];
}

function parseStrategies(raw: string): Array<"divergence" | "supertrend" | "utbot" | "mrc" | "harmonic" | "forecast" | "cipher" | "valuearea" | "stpullback" | "cipherema"> {
  const known = ["divergence", "supertrend", "utbot", "mrc", "harmonic", "forecast", "cipher", "valuearea", "stpullback", "cipherema"] as const;
  const list = raw
    .toLowerCase()
    .split(",")
    .map((x) => x.trim())
    .flatMap((x) => (x === "both" ? ["divergence", "supertrend"] : [x]))
    .filter((x): x is (typeof known)[number] => (known as readonly string[]).includes(x));
  return list.length ? [...new Set(list)] : ["divergence"];
}

/**
 * Candles to load per market: CANDLE_LOOKBACK, or more if a strategy's ATR
 * needs it (UT Bot with ATR Period 300 needs 300+ finished candles before
 * its first value) -- plus 100 to let the ATR settle and leave history --
 * or 2x the Mean Reversion Channel's length + 100.
 */
export function candlesNeeded(): number {
  const s = config.strategy;
  let n = config.candleLookback;
  if (s.strategies.includes("utbot")) n = Math.max(n, s.utbotBuy.atrPeriod + 100, s.utbotSell.atrPeriod + 100);
  if (s.strategies.includes("supertrend")) n = Math.max(n, s.supertrendAtrLength + 100);
  // The channel's smoothing needs ~2x its length to match TradingView's to 0.01%.
  if (s.strategies.includes("mrc")) n = Math.max(n, 2 * s.mrc.length + 100);
  // The harmonic engine analyzes the last 1000 candles, like the indicator.
  if (s.strategies.includes("harmonic")) n = Math.max(n, 1000);
  if (s.strategies.includes("forecast")) n = Math.max(n, s.forecast.lookback + 20);
  // WaveTrend settles within ~100 candles; 300 leaves room for divergences.
  if (s.strategies.includes("cipher")) n = Math.max(n, 300);
  // Value area: two full days/weeks of its own candles (the finished one plus the current).
  if (s.strategies.includes("stpullback")) n = Math.max(n, 300);
  // (Cipher B + EMA loads its own, longer history: cemaCandleLimit().)
  if (s.strategies.includes("valuearea")) {
    const per = (s.valueArea.period === "week" ? 604800 : 86400) / intervalSecondsOf(intervalFor("valuearea"));
    n = Math.max(n, Math.min(2000, Math.ceil(2 * per + 10)));
  }
  return Math.ceil(n);
}

function utbotSettings(which: "BUY" | "SELL"): { keyValue: number; atrPeriod: number; heikinAshi: boolean } {
  const bool = (v: string) => v.toLowerCase() === "true";
  return {
    keyValue: numEnv(`UTBOT_${which}_KEY_VALUE`, numEnv("UTBOT_KEY_VALUE", 1)),
    atrPeriod: numEnv(`UTBOT_${which}_ATR_PERIOD`, numEnv("UTBOT_ATR_PERIOD", 10)),
    heikinAshi: bool(strEnv(`UTBOT_${which}_HEIKIN_ASHI`, strEnv("UTBOT_HEIKIN_ASHI", "false"))),
  };
}

const VALID_INTERVALS = ["1m", "5m", "15m", "1h", "4h", "1d"];
function intervalSecondsOf(iv: string): number {
  const n = parseInt(iv, 10) || 1;
  return n * (iv.endsWith("m") ? 60 : iv.endsWith("h") ? 3600 : iv.endsWith("d") ? 86400 : 604800);
}
const BASE_INTERVAL = config.candleInterval;

/** Cipher B + EMA: the candle size fetched from Phoenix (12h is built from 4h). */
export function cemaFetchInterval(): string {
  return intervalFor("cipherema") === "12h" ? "4h" : intervalFor("cipherema");
}
/** Candles to fetch for it: enough for the 200 EMA to settle (~3x its length), capped at 2000. */
export function cemaCandleLimit(): number {
  const per = intervalFor("cipherema") === "12h" ? 3 : 1;
  return Math.min(2000, (3 * config.strategy.cipherEma.slow + 100) * per);
}

/** The candle size a strategy trades on (its *_INTERVAL, else CANDLE_INTERVAL). */
export function intervalFor(strategy: string | undefined): string {
  const iv = strategy ? config.strategyIntervals[strategy] : "";
  if (strategy === "cipherema" && iv === "12h") return "12h";
  return iv && VALID_INTERVALS.includes(iv) ? iv : BASE_INTERVAL;
}

/**
 * Runs synchronous strategy code as if CANDLE_INTERVAL were `interval` --
 * every indicator, "finished candle" check and message then uses that
 * strategy's own candle size. Synchronous only, so nothing else can run
 * while the interval is switched.
 */
export function withInterval<T>(interval: string, fn: () => T): T {
  const prev = config.candleInterval;
  config.candleInterval = interval;
  try {
    return fn();
  } finally {
    config.candleInterval = prev;
  }
}
