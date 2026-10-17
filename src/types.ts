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
  rsiAtPivot: number;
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
  size: number; // base asset size
  entryPrice: number;
  stopLossPrice: number;
  takeProfitPrice?: number;
  openedAt: number;
}

export interface TradeDecision {
  market: string;
  action: "enter_long" | "enter_short" | "exit" | "hold";
  reason: string;
  sizeUsd?: number;
  stopLossPrice?: number;
  takeProfitPrice?: number;
}
