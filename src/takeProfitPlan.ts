import type { Side } from "./types.js";

/**
 * Works out the take-profit orders to place on Phoenix for one live
 * position, from its stored targets and its REAL open size (as vulcan's
 * position list reports it, so lot rounding is already applied).
 *
 * Stage 1 (first target): sell enough to recover the collateral committed
 * plus PROFIT_SHARE_AT_PARTIAL_PCT of the profit earned by then -- the
 * owner's rule. Stage 2 (second target): the rest.
 * When both targets are the same price (the Mean Reversion Channel's one
 * target), the whole position exits there.
 *
 * Only levels still ahead of the current price can be placed (a long's
 * take-profit must sit above the price). For positions adopted after the
 * fact: if the first target was already passed, the whole position exits
 * at the second; if both were passed, close now.
 */
export type TakeProfitPlan =
  | { kind: "ladder"; levels: Array<{ price: number; tokens?: string }>; note: string }
  | { kind: "close_now"; note: string }
  | { kind: "none"; note: string };

export function planTakeProfits(p: {
  side: Side;
  entryPrice: number;
  collateralUsd: number;
  profitSharePct: number;
  partialPrice: number;
  finalPrice: number;
  partialTaken: boolean;
  sizeTokens: number;
  sizeDecimals: number;
  currentPrice: number;
}): TakeProfitPlan {
  if (!Number.isFinite(p.sizeTokens) || p.sizeTokens <= 0) {
    return { kind: "none", note: "couldn't read the position's size from Phoenix" };
  }
  const long = p.side === "bid";
  const ahead = (price: number) => (long ? price > p.currentPrice : price < p.currentPrice);
  const scale = 10 ** p.sizeDecimals;
  const fmt = (x: number) => x.toFixed(p.sizeDecimals);

  if (!ahead(p.finalPrice)) {
    return { kind: "close_now", note: "both take-profit targets are already behind the current price" };
  }
  // One target (Mean Reversion Channel): both stages at the same price.
  if (p.partialPrice === p.finalPrice) {
    return { kind: "ladder", levels: [{ price: p.finalPrice }], note: "single target -- exits in full" };
  }
  if (p.partialTaken || !ahead(p.partialPrice)) {
    return {
      kind: "ladder",
      levels: [{ price: p.finalPrice }],
      note: p.partialTaken
        ? "first stage already done -- the rest exits at the second target"
        : "first target was already passed -- the whole position exits at the second target",
    };
  }

  const profitAtPartial = p.sizeTokens * (long ? p.partialPrice - p.entryPrice : p.entryPrice - p.partialPrice);
  const recoveryUsd = p.collateralUsd + Math.max(0, profitAtPartial) * (p.profitSharePct / 100);
  const firstTokens = Math.floor((Math.min(p.sizeTokens, recoveryUsd / p.partialPrice) + 1e-9) * scale) / scale;
  const restTokens = Number((p.sizeTokens - firstTokens).toFixed(p.sizeDecimals));

  // Too small to split at this lot size, or nothing meaningful left to
  // ride: exit everything at the first target (same as the old dust rule).
  if (firstTokens <= 0 || restTokens <= p.sizeTokens * 0.01) {
    return { kind: "ladder", levels: [{ price: p.partialPrice }], note: "too small to split -- exits in full at the first target" };
  }
  return {
    kind: "ladder",
    levels: [
      { price: p.partialPrice, tokens: fmt(firstTokens) },
      { price: p.finalPrice, tokens: fmt(restTokens) },
    ],
    note: "",
  };
}
