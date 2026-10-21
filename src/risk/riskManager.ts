import type { OpenPosition } from "../types.js";
import { config } from "../config.js";

export interface SizingInput {
  equityUsd: number;
  entryPrice: number;
  stopLossPrice: number;
  openPositions: OpenPosition[];
  market: string;
}

export interface SizingResult {
  allowed: boolean;
  reason?: string;
  sizeBaseAsset?: number;
  sizeUsd?: number;
}

/**
 * Computes position size from risk %, not a round-number guess: risk
 * amount / stop distance = size. That risk-based size is a starting
 * point, not the final answer -- a tight stop relative to the risk %
 * can imply a notional far bigger than the leverage/exposure caps allow
 * (e.g. 16.5% risk / 2.5% stop = 6.6x equity notional, before any cap is
 * even applied). Rather than rejecting the trade outright whenever that
 * happens, this shrinks the size down to whatever room the concurrency,
 * total-exposure, per-asset-exposure, and leverage limits still have --
 * never grows it past the risk-based figure. Only a genuine zero-room
 * case (already at max positions, or no room left under any cap) is
 * actually rejected.
 */
export function sizePosition(input: SizingInput): SizingResult {
  const { equityUsd, entryPrice, stopLossPrice, openPositions, market } = input;
  const r = config.risk;

  if (openPositions.length >= r.maxConcurrentPositions) {
    return { allowed: false, reason: `Max concurrent positions (${r.maxConcurrentPositions}) reached` };
  }

  const stopDistancePct = Math.abs(entryPrice - stopLossPrice) / entryPrice;
  if (stopDistancePct <= 0) {
    return { allowed: false, reason: "Invalid stop-loss distance (zero or negative)" };
  }

  const riskUsd = equityUsd * (r.maxRiskPerTradePct / 100);
  const riskBasedSizeUsd = riskUsd / stopDistancePct;

  const currentExposureUsd = openPositions.reduce((sum, p) => sum + p.size * p.entryPrice, 0);
  const roomUnderTotalExposureUsd = equityUsd * (r.maxTotalExposurePct / 100) - currentExposureUsd;

  const currentAssetExposureUsd = openPositions
    .filter((p) => p.market === market)
    .reduce((sum, p) => sum + p.size * p.entryPrice, 0);
  const roomUnderAssetExposureUsd = equityUsd * (r.maxSingleAssetExposurePct / 100) - currentAssetExposureUsd;

  // Leverage cap: total notional exposure / equity. Phoenix sets actual
  // tradeable leverage via per-market tiers, not a value this bot sends --
  // this is a bot-side sanity ceiling on top of whatever the market allows.
  // The room THIS trade has under it is maxLeverage*equity minus whatever
  // notional is already open.
  const roomUnderLeverageUsd = equityUsd * r.maxLeverage - currentExposureUsd;

  const sizeUsd = Math.min(riskBasedSizeUsd, roomUnderTotalExposureUsd, roomUnderAssetExposureUsd, roomUnderLeverageUsd);

  if (sizeUsd <= 0) {
    return {
      allowed: false,
      reason: "No room left for this market under the exposure/leverage caps",
    };
  }
  if (sizeUsd < r.minTradeUsd) {
    return {
      allowed: false,
      reason: `Only $${sizeUsd.toFixed(2)} of room left under the exposure/leverage caps -- below the $${r.minTradeUsd} minimum trade size`,
    };
  }

  const sizeBasedOnRisk = sizeUsd >= riskBasedSizeUsd - 1e-9; // essentially equal -- no cap bound it
  const sizeBaseAsset = sizeUsd / entryPrice;
  return {
    allowed: true,
    sizeBaseAsset,
    sizeUsd,
    reason: sizeBasedOnRisk
      ? undefined
      : `Sized down from the risk-based ${riskBasedSizeUsd.toFixed(2)} USD to ${sizeUsd.toFixed(2)} USD to stay within the exposure/leverage caps`,
  };
}

export function computeStopLossPrice(entryPrice: number, side: "long" | "short"): number {
  const dist = entryPrice * (config.risk.stopLossPct / 100);
  return side === "long" ? entryPrice - dist : entryPrice + dist;
}
