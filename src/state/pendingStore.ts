import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { Side, TradeStrategy } from "../types.js";

/**
 * LIMIT_ENTRIES: limit entry orders the bot has resting on Phoenix (or the
 * paper ledger), saved beside the positions file so a restart remembers
 * them -- otherwise a restarted bot would neither cancel a stale order nor
 * recognise its fill. One file per mode, written temp-file-then-rename.
 */
export interface PendingEntry {
  market: string;
  side: Side;
  strategy: TradeStrategy;
  /** Phoenix order ID, once known (found in the order list right after placing). */
  orderId?: string;
  price: number;
  /** Tokens sent (whole lots). */
  tokens: number;
  collateralUsd: number;
  stopLossPrice: number;
  partialTakeProfitPrice?: number;
  finalTakeProfitPrice?: number;
  signalTime?: number;
  reason: string;
  placedAt: number;
}

const DIR = join(homedir(), ".vulcan");
const FILE = process.env.PENDING_STATE_FILE || join(existsSync(DIR) ? DIR : process.cwd(), `trading-bot-pending-${config.mode}.json`);

export function loadPending(): PendingEntry[] {
  if (!existsSync(FILE)) return [];
  try {
    const x = JSON.parse(readFileSync(FILE, "utf-8"));
    if (!Array.isArray(x)) return [];
    if (x.length) logger.info("Loaded resting limit orders from a previous run", { count: x.length, markets: x.map((p: PendingEntry) => p.market) });
    return x as PendingEntry[];
  } catch (err) {
    logger.error("Couldn't read the saved limit-order list -- orders left on the exchange will be cancelled as unknown", { error: err instanceof Error ? err.message : String(err) });
    return [];
  }
}

export function savePending(list: PendingEntry[]): void {
  try {
    writeFileSync(`${FILE}.tmp`, JSON.stringify(list, null, 2));
    renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    logger.error("Failed to save the limit-order list", { error: err instanceof Error ? err.message : String(err) });
  }
}
