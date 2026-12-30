export interface Candle {
  time: number; // unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type Side = "bid" | "ask"; // bid = buy/long, ask = sell/short exit

export interface DivergenceSignal {
  type: "bullish" | "bearish";
  // index into the candle array where the second (confirming) pivot sits
  pivotIndex: number;
  priceAtPivot: number;
  // the earlier of the two compared pivots -- where it sits and its price
  prevPivotIndex: number;
  prevPriceAtPivot: number;
  rsiAtPivot: number;
  // RSI at the earlier of the two compared pivots. This is the one that's
  // checked against the oversold/overbought threshold -- by definition of
  // divergence, rsiAtPivot (the later, confirming pivot) has already moved
  // away from that extreme (higher than this for bullish, lower for
  // bearish), so it's this earlier reading that shows the setup actually
  // started from a genuine oversold/overbought extreme.
  prevRsiAtPivot: number;
}

export interface FibLevels {
  zero: number;
  p382: number;
  p5: number;
  p618: number;
  one: number;
  neg382: number;
  neg618: number;
  neg1272: number;
  neg1618: number;
  neg2618: number;
  neg3618: number;
}

export interface OpenPosition {
  market: string;
  side: Side;
  size: number; // base asset size still open -- shrinks after a partial take-profit
  originalSize: number; // base asset size at entry, kept for logging
  entryPrice: number;
  // The real dollar amount committed to this position -- isolated margin
  // collateral (notional / MAX_LEVERAGE), not the full leveraged notional.
  // Used at the partial take-profit to size an exit that recovers exactly
  // this amount (plus a small buffer), not an arbitrary fraction.
  collateralUsd: number;
  stopLossPrice: number;
  // Two-stage take-profit: `partial` fires first (closing
  // config.risk.partialTakeProfitPct of the position), `final` closes
  // whatever's left once it's been hit. Vulcan's native --tp is a single
  // price per order in both paper and live, so this scaled exit is
  // entirely bot-managed rather than an on-chain bracket.
  partialTakeProfitPrice?: number;
  finalTakeProfitPrice?: number;
  partialTaken: boolean;
  // Live mode: true once both take-profit stages sit on Phoenix as real
  // orders (vulcan trade set-tpsl). Phoenix then runs the exits; the bot
  // only watches for fills. Unset/false = not placed yet (or failed).
  nativeTakeProfit?: boolean;
  // Which strategy opened it (unset = divergence, for older positions).
  // Supertrend positions have no take-profit: they exit on the opposite flip.
  strategy?: TradeStrategy;
  openedAt: number;
  /** Unix ms after which the bot closes the trade (harmonic time limit). */
  deadline?: number;
  /** Opened by a LIMIT_ENTRIES limit order (its stop is checked strictly: closed if it can't be placed). */
  viaLimit?: boolean;
}

export interface TradeDecision {
  market: string;
  action: "enter_long" | "enter_short" | "exit" | "hold";
  reason: string;
  sizeUsd?: number;
  stopLossPrice?: number;
  partialTakeProfitPrice?: number;
  finalTakeProfitPrice?: number;
  /** Which strategy produced this decision (unset = divergence). */
  strategy?: TradeStrategy;
  /** Supertrend: open time of the finished candle the flip happened on. */
  signalTime?: number;
  /** Close the trade if it's still open this long after entry (harmonic time limit). */
  maxHoldMs?: number;
  /** LIMIT_ENTRIES: rest a limit order at this price instead of entering at market. */
  limitPrice?: number;
}

export type TradeStrategy = "divergence" | "supertrend" | "utbot" | "mrc" | "harmonic" | "forecast" | "cipher" | "valuearea" | "stpullback" | "cipherema";

/** Trend-following strategies: no take-profit, exit on the opposite signal. */
export function isTrendStrategy(s: TradeStrategy | undefined): boolean {
  return s === "supertrend" || s === "utbot" || s === "forecast" || s === "cipher";
}
