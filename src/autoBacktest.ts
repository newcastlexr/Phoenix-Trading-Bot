import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { notifyDiscord } from "./notify/discord.js";

// Change this to have the bot run the backtest once more after the next
// deploy. A marker file on the persistent disk (~/.vulcan) records that this
// run was posted, so ordinary restarts don't repeat it.
const BACKTEST_RUN_ID = "2026-11-08-vstop-filter";

/** Discord allows 2,000 characters per message; leave room for the code block. */
function discordChunks(text: string, limit = 1900): string[] {
  const chunks: string[] = [];
  for (const section of text.split(/\n\s*\n/)) {
    let cur = "";
    for (const line of section.split("\n")) {
      if (cur && cur.length + line.length + 1 > limit) {
        chunks.push(cur);
        cur = "";
      }
      cur = cur ? `${cur}\n${line}` : line.slice(0, limit);
    }
    if (cur.trim()) chunks.push(cur);
  }
  return chunks;
}

/**
 * Runs `node dist/backtest.js` once, in a separate process so the trading
 * loop isn't slowed, and posts the results to Discord -- for checking them
 * from a phone without the Render Shell. Market data only: the backtest
 * never touches the wallet or places an order. BACKTEST_ON_START=false
 * turns it off.
 */
export function runBacktestOnceInBackground(): void {
  if (!config.discordWebhookUrl || process.env.BACKTEST_ON_START === "false") return;
  const markerDir = join(homedir(), ".vulcan");
  const marker = join(markerDir, `backtest-posted-${BACKTEST_RUN_ID}`);
  if (existsSync(marker)) return;

  const script = join(dirname(fileURLToPath(import.meta.url)), "backtest.js");
  logger.info("Running the backtest in the background; results go to Discord", { runId: BACKTEST_RUN_ID });
  execFile(
    process.execPath,
    [script],
    { env: process.env, maxBuffer: 5 * 1024 * 1024, timeout: 20 * 60 * 1000 },
    async (err, stdout, stderr) => {
      // Keep the report, drop any log lines the child printed along the way.
      const report = String(stdout)
        .split("\n")
        .filter((l) => !/^\d{4}-\d\d-\d\dT\S+ \[(info|warn|error|debug)\]/.test(l))
        .join("\n")
        .trim();
      try {
        if (report) {
          logger.info(`Backtest results:\n${report}`);
          await notifyDiscord("📊 **Backtest results** -- UT Bot, Supertrend, divergence and Mean Reversion Channel: normal sizing vs momentum sizing vs skipping weak-momentum trades, and with vs without the Volatility Stop trend filter. Replayed on past candles only; no trades were placed.");
          for (const chunk of discordChunks(report)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (err) {
          const why = (String(stderr).trim() || err.message).slice(0, 1500);
          logger.warn("Backtest run failed", { error: why });
          await notifyDiscord(`⚠️ **Backtest didn't finish** -- ${why}`);
        }
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(marker, new Date().toISOString());
      } catch (e) {
        logger.warn("Couldn't post backtest results", { error: e instanceof Error ? e.message : String(e) });
      }
    }
  );
}
