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
 * amount / stop distance = size. Also enforces the concurrency, total
 * exposure, and per-asset exposure limits from config before approving.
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
  const sizeUsd = riskUsd / stopDistancePct;
  const sizeBaseAsset = sizeUsd / entryPrice;

  const currentExposureUsd = openPositions.reduce((sum, p) => sum + p.size * p.entryPrice, 0);
  const totalExposureAfter = currentExposureUsd + sizeUsd;
  const maxTotalExposureUsd = equityUsd * (r.maxTotalExposurePct / 100);
  if (totalExposureAfter > maxTotalExposureUsd) {
    return {
      allowed: false,
      reason: `Would exceed max total exposure (${r.maxTotalExposurePct}% of equity)`,
    };
  }

  const currentAssetExposureUsd = openPositions
    .filter((p) => p.market === market)
    .reduce((sum, p) => sum + p.size * p.entryPrice, 0);
  const assetExposureAfter = currentAssetExposureUsd + sizeUsd;
  const maxAssetExposureUsd = equityUsd * (r.maxSingleAssetExposurePct / 100);
  if (assetExposureAfter > maxAssetExposureUsd) {
    return {
      allowed: false,
      reason: `Would exceed max single-asset exposure (${r.maxSingleAssetExposurePct}% of equity) for ${market}`,
    };
  }

  // Leverage cap: total notional exposure / equity. Phoenix sets actual
  // tradeable leverage via per-market tiers, not a value this bot sends --
  // this is a bot-side sanity ceiling on top of whatever the market allows.
  const impliedLeverage = totalExposureAfter / equityUsd;
  if (impliedLeverage > r.maxLeverage) {
    return {
      allowed: false,
      reason: `Would exceed max leverage (${r.maxLeverage}x) -- implied ${impliedLeverage.toFixed(2)}x`,
    };
  }

  return { allowed: true, sizeBaseAsset, sizeUsd };
}

export function computeStopLossPrice(entryPrice: number, side: "long" | "short"): number {
  const dist = entryPrice * (config.risk.stopLossPct / 100);
  return side === "long" ? entryPrice - dist : entryPrice + dist;
}
