import { closeSync, existsSync, openSync, readSync, readdirSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { logger } from "./logger.js";
import { notifyDiscord } from "./notify/discord.js";

// Keeps the persistent disk (~/.vulcan, 1 GB on Render) from filling up.
// Vulcan appends to its own log files there (agent-session-summaries.jsonl
// grew to 958 MB and filled the disk, which broke the position file, the
// trade journal and the wallet session). Any .jsonl log over the limit is
// cut down to its most recent lines; the bot's own state files are .json,
// so they are never touched.
const DIR = join(homedir(), ".vulcan");
const MAX_LOG_BYTES = 50 * 1024 * 1024;
const KEEP_BYTES = 2 * 1024 * 1024;
const LOW_SPACE_BYTES = 50 * 1024 * 1024;
const ALERT_EVERY_MS = 6 * 60 * 60 * 1000;
let lastAlertAt = 0;

function trimToTail(path: string, size: number): void {
  const start = size - KEEP_BYTES;
  const buf = Buffer.alloc(KEEP_BYTES);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, KEEP_BYTES, start);
  } finally {
    closeSync(fd);
  }
  // Start at a full line so the file stays valid JSON-lines.
  const nl = buf.indexOf(0x0a);
  const tail = nl >= 0 ? buf.subarray(nl + 1) : Buffer.alloc(0);
  writeFileSync(path, tail);
}

export function guardDisk(): void {
  if (!existsSync(DIR)) return;
  try {
    for (const name of readdirSync(DIR)) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(DIR, name);
      const { size } = statSync(path);
      if (size <= MAX_LOG_BYTES) continue;
      try {
        trimToTail(path, size);
      } catch {
        // No room even for the trimmed copy -- empty it instead.
        writeFileSync(path, "");
      }
      logger.warn("Trimmed an oversized log on the data disk", { file: name, mb: Math.round(size / 1048576) });
    }
  } catch (err) {
    logger.warn("Disk check failed", { error: err instanceof Error ? err.message : String(err) });
  }
  try {
    const s = statfsSync(DIR);
    const free = s.bavail * s.bsize;
    if (free < LOW_SPACE_BYTES && Date.now() - lastAlertAt > ALERT_EVERY_MS) {
      lastAlertAt = Date.now();
      const msg = `⚠️ **Bot data disk almost full** -- ${Math.round(free / 1048576)} MB left on ~/.vulcan. When it fills, the bot can't save open positions or the trade journal. Open Render → Shell and run: du -sh ~/.vulcan/* | sort -h | tail`;
      logger.error("Data disk almost full", { freeMb: Math.round(free / 1048576) });
      void notifyDiscord(msg);
    }
  } catch {
    // statfs isn't available everywhere; the trimming above still runs.
  }
}
