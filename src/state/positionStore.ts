import { readFileSync, writeFileSync, existsSync, renameSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { OpenPosition } from "../types.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import { notifyDiscord } from "../notify/discord.js";

/**
 * Where this process's own view of open positions is persisted, so a
 * restart doesn't start from a blank slate. This file is written only by
 * this bot and read only by this bot -- that's what makes it safe to
 * trust on reload without re-verifying the stop-loss/take-profit targets
 * against anything: if a position is in here, this bot itself computed
 * those targets on some earlier run and already placed the real order.
 *
 * This fixes a real gap found during paper testing: with no persisted
 * state, every restart began with an empty `openPositions` array, so a
 * restart while a position was still open had no way of knowing it
 * already existed -- the entry loop's "already in this market, skip"
 * check only works against positions this process remembers, and on a
 * cold start it remembers nothing. Two restarts 2.5 minutes apart on the
 * same live divergence signal is exactly how that produced a doubled
 * SILVER position in paper mode; in live mode the same gap would double
 * real exposure on every crash/restart.
 */
// The project folder is wiped on every Render deploy/restart, so a state
// file there never actually survived the restarts it exists for. vulcan's
// own data folder (~/.vulcan) is a persistent disk on Render -- the reason
// the wallet survives deploys -- so keep this bot's state beside it.
// POSITIONS_STATE_FILE overrides; falls back to the project folder when
// ~/.vulcan doesn't exist (e.g. a dev machine without vulcan set up).
//
// One file PER MODE: paper and live positions must never mix. With a
// single file, switching TRADING_MODE from paper to live loaded a
// simulated $1,150 NBIS position as if it were real, and the bot would
// have managed the real (much smaller) NBIS position with the paper
// entry's collateral and targets.
const VULCAN_DIR = join(homedir(), ".vulcan");
const PROJECT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATE_FILE =
  process.env.POSITIONS_STATE_FILE ||
  join(existsSync(VULCAN_DIR) ? VULCAN_DIR : PROJECT_DIR, `trading-bot-positions-${config.mode}.json`);

function readState(file: string): OpenPosition[] {
  const positions = JSON.parse(readFileSync(file, "utf-8")) as OpenPosition[];
  if (!Array.isArray(positions)) throw new Error("not a list of positions");
  return positions;
}

export function loadPositions(): OpenPosition[] {
  // The main file, else the backup kept beside it (a deploy that stopped the
  // bot mid-write once left the main file unreadable and every position
  // untracked -- 2026-12-10).
  for (const file of [STATE_FILE, `${STATE_FILE}.bak`]) {
    if (!existsSync(file)) continue;
    try {
      const positions = readState(file);
      if (positions.length > 0) {
        logger.info("Loaded persisted position state from a previous run", {
          count: positions.length,
          markets: positions.map((p) => p.market),
          ...(file !== STATE_FILE ? { from: "backup" } : {}),
        });
      }
      return positions;
    } catch (err) {
      logger.error("Couldn't read the saved position state", { file, error: err instanceof Error ? err.message : String(err) });
      void notifyDiscord(`⚠️ **Saved position list couldn't be read** (${file.endsWith(".bak") ? "backup" : "main file"}) -- ${file.endsWith(".bak") ? "open positions will be recovered from the trade journal where possible." : "trying the backup."}`);
    }
  }
  return [];
}

let lastSaveAlertAt = 0;

export function savePositions(positions: OpenPosition[]): void {
  try {
    // Write a temp file and swap it in, so a restart mid-write can never leave
    // a half-written file; the previous good copy is kept as the backup.
    const tmp = `${STATE_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(positions, null, 2));
    if (existsSync(STATE_FILE)) {
      try {
        readState(STATE_FILE);
        copyFileSync(STATE_FILE, `${STATE_FILE}.bak`);
      } catch {
        /* the current file is damaged -- keep the older backup */
      }
    }
    renameSync(tmp, STATE_FILE);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.error("Failed to persist position state -- a restart before this succeeds would lose track of open positions", { error });
    if (Date.now() - lastSaveAlertAt > 60 * 60 * 1000) {
      lastSaveAlertAt = Date.now();
      void notifyDiscord(`⚠️ **Bot couldn't save its open positions** (${error}). If it restarts now it will lose track of them. Check the Render logs / disk space.`);
    }
  }
}
