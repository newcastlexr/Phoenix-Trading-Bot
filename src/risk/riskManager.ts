import type { OpenPosition } from "../types.js";
import { config } from "../config.js";

export interface SizingInput {
  equityUsd: number;
  entryPrice: number;
  stopLossPrice: number;
  openPositions: OpenPosition[];
  market: string;
  /**
   * Your own money already committed as margin across ALL open positions.
   * Live mode passes Phoenix's figures (covers positions the bot isn't
   * tracking too); otherwise the tracked positions' recorded collateral.
   */
  committedMarginUsd?: number;
  /** Cash still free to post as margin (live mode); the trade's margin must fit in it. */
  freeCollateralUsd?: number | null;
  /** Strategy allowance (risk/allowance.ts): scales the risk per trade and the per-market cap. Default 1. */
  allowanceMult?: number;
  /** Money this trade must leave untouched (the reserve for boosted strategies). Default 0. */
  holdBackUsd?: number;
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
/**
 * Your money posted as margin for a position of this size: position /
 * MAX_LEVERAGE plus the COLLATERAL_BUFFER_PCT cushion. The one formula
 * used for the --collateral sent to Phoenix, the bot's own records, the
 * Discord message, and the exposure caps below.
 */
export function marginForNotional(notionalUsd: number): number {
  return notionalUsd * marginPerNotional();
}

function marginPerNotional(): number {
  return 1 / config.risk.maxLeverage + config.risk.collateralBufferPct / 100;
}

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

  // Liquidation check. An isolated position is liquidated once losses eat
  // the posted margin down to the maintenance margin. Conservatively
  // assume maintenance = half the initial margin at MAX_LEVERAGE (the
  // pattern Phoenix showed: NBIS initial $3.34 / maintenance $1.67), so
  // liquidation comes after a move of about marginPerNotional - 0.5 /
  // MAX_LEVERAGE -- ~11% at 5x, ~26% at 2x. A stop past that never gets
  // the chance to fire (Supertrend stops on daily candles can sit 15-30%
  // away). Leave a 10% margin of error.
  const liquidationDistancePct = marginPerNotional() - 0.5 / r.maxLeverage;
  if (stopDistancePct >= liquidationDistancePct * 0.9) {
    return {
      allowed: false,
      reason: `Stop is ${(stopDistancePct * 100).toFixed(1)}% away, but at ${r.maxLeverage}x the position would be liquidated after roughly a ${(liquidationDistancePct * 100).toFixed(0)}% move -- lower MAX_LEVERAGE to take trades with stops this wide`,
    };
  }

  const mult = input.allowanceMult ?? 1;
  const holdBack = Math.max(0, input.holdBackUsd ?? 0);
  const riskUsd = equityUsd * ((r.maxRiskPerTradePct * mult) / 100);
  const riskBasedSizeUsd = riskUsd / stopDistancePct;

  // The exposure caps are measured in YOUR MONEY -- margin actually
  // committed -- not leveraged position value (owner's rule, 2026-10-21).
  // MAX_SINGLE_ASSET_EXPOSURE_PCT = 21 means a trade may tie up 21% of the
  // account as margin; at MAX_LEVERAGE 3 that's a position worth 63% of
  // the account. MAX_TOTAL_EXPOSURE_PCT caps the margin across all open
  // trades. Each trade posts marginForNotional() (position / MAX_LEVERAGE
  // plus the fee cushion), so margin room converts to position size by
  // dividing by that per-dollar margin.
  const leverage = r.maxLeverage;
  const committedMarginUsd =
    input.committedMarginUsd ?? openPositions.reduce((sum, p) => sum + p.collateralUsd, 0);
  const perNotional = marginPerNotional();
  const roomUnderTotalExposureUsd = (equityUsd * (r.maxTotalExposurePct / 100) - committedMarginUsd - holdBack) / perNotional;

  const marketMarginUsd = openPositions.filter((p) => p.market === market).reduce((sum, p) => sum + p.collateralUsd, 0);
  const roomUnderAssetExposureUsd = (equityUsd * (Math.min(100, r.maxSingleAssetExposurePct * Math.max(1, mult)) / 100) - marketMarginUsd) / perNotional;

  // Account-level sanity ceiling: total position value <= MAX_LEVERAGE x
  // account. Normally implied by the margin caps above.
  const currentExposureUsd = openPositions.reduce((sum, p) => sum + p.size * p.entryPrice, 0);
  const roomUnderLeverageUsd = equityUsd * leverage - currentExposureUsd;

  // Phoenix refuses an order whose margin is more than the free cash in the
  // account ("Insufficient parent collateral"). Keep 2% back for rounding.
  const free = input.freeCollateralUsd;
  const roomUnderFreeCashUsd = free === undefined || free === null ? Infinity : (Math.max(0, free - holdBack) * 0.98) / perNotional;

  const sizeUsd = Math.min(riskBasedSizeUsd, roomUnderTotalExposureUsd, roomUnderAssetExposureUsd, roomUnderLeverageUsd, roomUnderFreeCashUsd);

  if (sizeUsd <= 0) {
    return {
      allowed: false,
      reason: holdBack > 0 ? `No room left: $${holdBack.toFixed(2)} of the account is held for the boosted strategies` : "No room left for this market under the exposure/leverage caps",
    };
  }
  if (sizeUsd < r.minTradeUsd && sizeUsd === roomUnderFreeCashUsd) {
    return {
      allowed: false,
      reason: `Only $${Math.max(0, free ?? 0).toFixed(2)} of free cash in the account${holdBack > 0 ? ` ($${holdBack.toFixed(2)} of it held for the boosted strategies)` : ""} -- the rest is posted as margin on open trades. Too little for the $${r.minTradeUsd} minimum trade; waits until a trade closes`,
    };
  }
  if (sizeUsd < r.minTradeUsd) {
    return {
      allowed: false,
      reason: `Only $${sizeUsd.toFixed(2)} of position room left under the exposure caps -- below the $${r.minTradeUsd} minimum trade size`,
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
      : `Sized down from the risk-based ${riskBasedSizeUsd.toFixed(2)} USD to ${sizeUsd.toFixed(2)} USD (${marginForNotional(sizeUsd).toFixed(2)} USD of your money at ${leverage}x) to stay within the exposure caps`,
  };
}

export function computeStopLossPrice(entryPrice: number, side: "long" | "short"): number {
  const dist = entryPrice * (config.risk.stopLossPct / 100);
  return side === "long" ? entryPrice - dist : entryPrice + dist;
}
