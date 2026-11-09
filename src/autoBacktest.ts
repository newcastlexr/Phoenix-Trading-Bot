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
const BACKTEST_RUN_ID = "2026-11-08-timeframes";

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

// Candle sizes to compare (the bot's own one gets the full report).
const COMPARE_INTERVALS = ["5m", "1h", "4h"];

/** Runs one backtest in a child process; returns its report without log lines. */
function runChild(script: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ out: string; err?: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [script, ...args], { env, maxBuffer: 5 * 1024 * 1024, timeout: 20 * 60 * 1000 }, (err, stdout, stderr) => {
      const out = String(stdout)
        .split("\n")
        .filter((l) => !/^\d{4}-\d\d-\d\dT\S+ \[(info|warn|error|debug)\]/.test(l))
        .join("\n")
        .trim();
      resolve({ out, err: err ? (String(stderr).trim() || err.message).slice(0, 1500) : undefined });
    });
  });
}

/**
 * Runs the backtest once after a deploy, in separate processes one after
 * another so the trading loop isn't slowed, and posts the results to
 * Discord -- for checking them from a phone without the Render Shell. The
 * bot's own candle size gets the full report; the other sizes in
 * COMPARE_INTERVALS get two-line summaries. Market data only: never touches
 * the wallet or places an order. BACKTEST_ON_START=false turns it off.
 */
export function runBacktestOnceInBackground(): void {
  if (!config.discordWebhookUrl || process.env.BACKTEST_ON_START === "false") return;
  const markerDir = join(homedir(), ".vulcan");
  const marker = join(markerDir, `backtest-posted-${BACKTEST_RUN_ID}`);
  if (existsSync(marker)) return;

  const script = join(dirname(fileURLToPath(import.meta.url)), "backtest.js");
  logger.info("Running the backtest in the background; results go to Discord", { runId: BACKTEST_RUN_ID });
  void (async () => {
    try {
      const full = await runChild(script, [], process.env);
      if (full.out) {
        logger.info(`Backtest results:\n${full.out}`);
        await notifyDiscord(
          `📊 **Backtest results (${config.candleInterval} candles)** -- each strategy: every trade, momentum sizing and skipping, MRC stop sizes, and with vs without the Volatility Stop trend filter. Replayed on past candles only; no trades were placed. Other candle sizes follow.`
        );
        for (const chunk of discordChunks(full.out)) await notifyDiscord("```\n" + chunk + "\n```");
      }
      if (full.err) {
        logger.warn("Backtest run failed", { error: full.err });
        await notifyDiscord(`⚠️ **Backtest didn't finish** -- ${full.err}`);
      }

      const others: string[] = [];
      for (const iv of COMPARE_INTERVALS.filter((iv) => iv !== config.candleInterval)) {
        const r = await runChild(script, ["--summary"], { ...process.env, CANDLE_INTERVAL: iv });
        if (r.out) others.push(r.out);
        if (r.err) others.push(`${iv} candles: didn't finish -- ${r.err.split("\n")[0].slice(0, 300)}`);
      }
      if (others.length) {
        logger.info(`Backtest summaries:\n${others.join("\n\n")}`);
        await notifyDiscord(
          "📊 **Same strategies on other candle sizes** -- line 1: every trade (trades, win rate, result, worst drop). Line 2: skipping weak momentum, MRC's best stop size, and the trend filter vs the same stretch without it."
        );
        for (const chunk of discordChunks(others.join("\n\n"))) await notifyDiscord("```\n" + chunk + "\n```");
      }
      mkdirSync(markerDir, { recursive: true });
      writeFileSync(marker, new Date().toISOString());
    } catch (e) {
      logger.warn("Couldn't post backtest results", { error: e instanceof Error ? e.message : String(e) });
    }
  })();
}
