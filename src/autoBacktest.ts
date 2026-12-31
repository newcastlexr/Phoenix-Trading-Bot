import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "./config.js";
import { logger } from "./logger.js";
import { notifyDiscord } from "./notify/discord.js";

// Change this to have the bot run the backtest once more after the next
// deploy. A marker file on the persistent disk (~/.vulcan) records that this
// run was posted for these settings, so ordinary restarts don't repeat it --
// but changing a trading setting in Render does (settingsFingerprint).
const BACKTEST_RUN_ID = "2026-11-14-long-short";
// Same idea for the MRC settings optimizer (posted once per id).
const OPTIMIZE_RUN_ID = "2026-11-10-mrc-focus";
// Arguments for this optimizer run (round 2: finer 1h grid + higher-timeframe trend filter).
const OPTIMIZE_ARGS = ["1h", "--focus"];
// Supertrend riding the Volatility Stop: timeframe / Length / ATR sweep plus
// the take-profit scenario (posted once per id). Args: chart interval, TP %.
const SWEEP_RUN_ID = "2026-11-14-vstop-sweep-2";
const SWEEP_ARGS = ["1h", "5"];
// VuManChu Cipher B signals test (posted once per id). Args: intervals, stop %.
const CIPHER_RUN_ID = "2026-11-16-cipher-b-5m-15m";
const CIPHER_ARGS = ["5m,15m", "5"];
// Anchored VWAP Pullback (PhenLabs) test: runs once even with BACKTEST_ON_START=false
// (owner asked for it after turning the regular backtests off). AVPT_TEST=false skips it.
const AVPT_RUN_ID = "2026-12-04-avpt";
const AVPT_ARGS = ["15m,1h,4h"];
// Value-area range test (owner's AAVP idea): same one-off rules. VA_TEST=false skips it.
const VA_RUN_ID = "2026-12-09-value-area-reentry-edge";
// Supertrend pullback test (owner's Fib idea): same one-off rules. STFIB_TEST=false skips it.
const STFIB_RUN_ID = "2026-12-10-supertrend-fib-sma9-36";
// Mean-reversion half-life filter + Kelly sizing test: same one-off rules. OU_TEST=false skips it.
const OU_RUN_ID = "2026-12-14-ou-half-life";
// Cipher B + EMA pullback test (owner's strategy, 2026-12-30): same one-off rules. CEMA_TEST=false skips it.
const CEMA_RUN_ID = "2026-12-30-cipher-ema-minstop";
// ADX check of real value-area / MRC trades (owner's question, 2026-12-31). ADX_TEST=false skips it.
const ADX_RUN_ID = "2026-12-31-adx";

/**
 * A short fingerprint of the trading settings (strategy, candle sizes,
 * indicator and filter settings -- never wallet, keys or webhook). It's
 * part of the marker name, so changing a setting in Render reruns the
 * backtest with the new settings after the redeploy.
 */
const SETTING_NAMES = /^(STRATEGY|MARKETS|CANDLE_INTERVAL|CANDLE_LOOKBACK|STOP_LOSS_PCT|MAX_LEVERAGE|PROFIT_SHARE_AT_PARTIAL_PCT|(DIVERGENCE|FIB|FORECAST|HARMONIC|MOMENTUM|MRC|RSI|SUPERTREND|UTBOT|VSTOP)_[A-Z0-9_]+)$/;
export function settingsFingerprint(env: NodeJS.ProcessEnv = process.env): string {
  const pairs = Object.keys(env)
    .filter((k) => SETTING_NAMES.test(k) && env[k] !== "")
    .sort()
    .map((k) => `${k}=${env[k]!.trim()}`);
  return createHash("sha256").update(pairs.join("\n")).digest("hex").slice(0, 10);
}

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
function runChild(
  script: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ out: string; err?: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script, ...args],
      { env, maxBuffer: 5 * 1024 * 1024, timeout: 20 * 60 * 1000 },
      (err, stdout, stderr) => {
        const out = String(stdout)
          .split("\n")
          .filter(
            (l) => !/^\d{4}-\d\d-\d\dT\S+ \[(info|warn|error|debug)\]/.test(l),
          )
          .join("\n")
          .trim();
        resolve({
          out,
          err: err
            ? (String(stderr).trim() || err.message).slice(0, 1500)
            : undefined,
        });
      },
    );
  });
}

/**
 * Runs the backtest once after a deploy and then weekly, in separate processes one after
 * another so the trading loop isn't slowed, and posts the results to
 * Discord -- for checking them from a phone without the Render Shell. The
 * bot's own candle size gets the full report; the other sizes in
 * COMPARE_INTERVALS get three-line summaries. Market data only: never touches
 * the wallet or places an order. BACKTEST_ON_START=false turns it off.
 */
let running = false;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function runBacktestOnceInBackground(): void {
  if (!config.discordWebhookUrl || running) return;
  const markerDir = join(homedir(), ".vulcan");
  const marker = join(markerDir, `backtest-posted-${BACKTEST_RUN_ID}-${settingsFingerprint()}`);
  const lastRunFile = join(markerDir, "backtest-last-run");
  const afterDeploy =
    process.env.BACKTEST_ON_START !== "false" && !existsSync(marker);
  // Weekly: 5m candles only reach back a week, so a fresh run each week builds
  // up evidence across different weeks. BACKTEST_WEEKLY=false turns it off.
  // (no record yet: count from the last deploy run, so a deploy doesn't trigger a repeat)
  const lastRun = existsSync(lastRunFile)
    ? statSync(lastRunFile).mtimeMs
    : existsSync(marker)
      ? statSync(marker).mtimeMs
      : 0;
  const weekly =
    process.env.BACKTEST_WEEKLY !== "false" &&
    existsSync(marker) &&
    Date.now() - lastRun >= WEEK_MS;
  const optMarker = join(markerDir, `optimizer-posted-${OPTIMIZE_RUN_ID}`);
  const optimize =
    process.env.BACKTEST_ON_START !== "false" && !existsSync(optMarker);
  const sweepMarker = join(markerDir, `sweep-posted-${SWEEP_RUN_ID}`);
  const sweep =
    process.env.BACKTEST_ON_START !== "false" && !existsSync(sweepMarker);
  const cipherMarker = join(markerDir, `cipher-posted-${CIPHER_RUN_ID}`);
  const cipher = process.env.BACKTEST_ON_START !== "false" && !existsSync(cipherMarker);
  const avptMarker = join(markerDir, `avpt-posted-${AVPT_RUN_ID}`);
  const avpt = process.env.AVPT_TEST !== "false" && !existsSync(avptMarker);
  const vaMarker = join(markerDir, `va-posted-${VA_RUN_ID}`);
  const va = process.env.VA_TEST !== "false" && !existsSync(vaMarker);
  const stfibMarker = join(markerDir, `stfib-posted-${STFIB_RUN_ID}`);
  const stfib = process.env.STFIB_TEST !== "false" && !existsSync(stfibMarker);
  const ouMarker = join(markerDir, `ou-posted-${OU_RUN_ID}`);
  const ou = process.env.OU_TEST !== "false" && !existsSync(ouMarker);
  const cemaMarker = join(markerDir, `cema-posted-${CEMA_RUN_ID}`);
  const cema = process.env.CEMA_TEST !== "false" && !existsSync(cemaMarker);
  const adxMarker = join(markerDir, `adx-posted-${ADX_RUN_ID}`);
  const adx = process.env.ADX_TEST !== "false" && !existsSync(adxMarker);
  if (!afterDeploy && !weekly && !optimize && !sweep && !cipher && !avpt && !va && !stfib && !ou && !cema && !adx) return;
  running = true;

  const script = join(dirname(fileURLToPath(import.meta.url)), "backtest.js");
  logger.info("Running the backtest in the background; results go to Discord", {
    runId: BACKTEST_RUN_ID,
  });
  void (async () => {
    try {
      if (afterDeploy || weekly) {
        const full = await runChild(script, [], process.env);
        if (full.out) {
          logger.info(`Backtest results:\n${full.out}`);
          await notifyDiscord(
            `📊 **${weekly ? "Weekly backtest" : "Backtest results"} (your settings: each strategy on its own candle size)** -- every trade, momentum sizing and skipping, MRC stop sizes, and with vs without the Volatility Stop trend filter. Replayed on past candles only; no trades were placed. Other candle sizes follow.`,
          );
          for (const chunk of discordChunks(full.out))
            await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (full.err) {
          logger.warn("Backtest run failed", { error: full.err });
          await notifyDiscord(`⚠️ **Backtest didn't finish** -- ${full.err}`);
        }

        const others: string[] = [];
        for (const iv of COMPARE_INTERVALS.filter(
          (iv) => iv !== config.candleInterval,
        )) {
          const r = await runChild(script, ["--summary"], {
            ...process.env,
            CANDLE_INTERVAL: iv,
          });
          if (r.out) others.push(r.out);
          if (r.err)
            others.push(
              `${iv} candles: didn't finish -- ${r.err.split("\n")[0].slice(0, 300)}`,
            );
        }
        if (others.length) {
          logger.info(`Backtest summaries:\n${others.join("\n\n")}`);
          await notifyDiscord(
            "📊 **Same strategies on other candle sizes** -- line 1: every trade (trades, win rate, result, worst drop). Line 2: skipping weak momentum, MRC's best stop size, and the trend filter vs the same stretch without it.",
          );
          for (const chunk of discordChunks(others.join("\n\n")))
            await notifyDiscord("```\n" + chunk + "\n```");
        }
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(marker, new Date().toISOString());
        writeFileSync(lastRunFile, new Date().toISOString());
      }
      if (optimize) {
        logger.info(
          "Running the MRC settings optimizer in the background; results go to Discord",
        );
        const r = await runChild(
          join(dirname(fileURLToPath(import.meta.url)), "optimize.js"),
          OPTIMIZE_ARGS,
          process.env,
        );
        if (r.out) {
          logger.info(`MRC optimizer results:\n${r.out}`);
          await notifyDiscord(
            "🔧 **MRC settings optimizer** -- for each candle size: hundreds of setting combinations, picked on the first 70% of the history and then CHECKED on the last 30% they never saw. Trust the check numbers; settings that only shine in the tuning period were fitted to luck.",
          );
          for (const chunk of discordChunks(r.out))
            await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err)
          await notifyDiscord(
            `⚠️ **MRC optimizer didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`,
          );
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(optMarker, new Date().toISOString());
      }
      if (sweep) {
        logger.info("Running the Volatility Stop sweep in the background; results go to Discord");
        const r = await runChild(
          join(dirname(fileURLToPath(import.meta.url)), "vstopSweep.js"),
          SWEEP_ARGS,
          process.env,
        );
        if (r.out) {
          logger.info(`Volatility Stop sweep results:\n${r.out}`);
          await notifyDiscord(
            "🧪 **Supertrend riding the Volatility Stop -- settings sweep** -- every Volatility Stop timeframe / Length / ATR factor over the same stretch, split into halves (a setting that made money in BOTH halves is less likely to be luck), then a take-profit at +" + SWEEP_ARGS[1] + "% from entry. Replayed on past candles only; no trades were placed.",
          );
          for (const chunk of discordChunks(r.out))
            await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err)
          await notifyDiscord(
            `⚠️ **Volatility Stop sweep didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`,
          );
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(sweepMarker, new Date().toISOString());
      }
      if (cipher) {
        logger.info("Running the Cipher B test in the background; results go to Discord");
        const r = await runChild(join(dirname(fileURLToPath(import.meta.url)), "cipherTest.js"), CIPHER_ARGS, process.env);
        if (r.out) {
          logger.info(`Cipher B test results:\n${r.out}`);
          await notifyDiscord(
            "🧪 **VuManChu Cipher B -- backtest** -- buy/sell circles and divergence dots as entries, two kinds of exit, with and without your Volatility Stop trend filter, all over the same stretch. Replayed on past candles only; no trades were placed."
          );
          for (const chunk of discordChunks(r.out)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err) await notifyDiscord(`⚠️ **Cipher B test didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`);
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(cipherMarker, new Date().toISOString());
      }
      if (avpt) {
        logger.info("Running the Anchored VWAP Pullback test in the background; results go to Discord");
        const r = await runChild(join(dirname(fileURLToPath(import.meta.url)), "avptTest.js"), AVPT_ARGS, process.env);
        if (r.out) {
          logger.info(`Anchored VWAP Pullback test results:\n${r.out}`);
          await notifyDiscord(
            "🧪 **Anchored VWAP Pullback (PhenLabs) -- backtest** -- each of the six profiles on 15m, 1h and 4h, two ways to take profit, with and without your Volatility Stop trend filter, fees included. Replayed on past candles only; no trades were placed."
          );
          for (const chunk of discordChunks(r.out)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err) await notifyDiscord(`⚠️ **Anchored VWAP Pullback test didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`);
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(avptMarker, new Date().toISOString());
      }
      if (va) {
        logger.info("Running the value-area range test in the background; results go to Discord");
        const r = await runChild(join(dirname(fileURLToPath(import.meta.url)), "vaTest.js"), [], process.env);
        if (r.out) {
          logger.info(`Value-area range test results:\n${r.out}`);
          await notifyDiscord(
            "🧪 **Value-area range (your AAVP idea) -- backtest** -- after price closes back inside the value area, one limit order at the line it came back through (long at the low line, short at the high line); weekly and daily profiles, 15m and 1h candles, exit at the opposite line (vs half at the POC, vs all at the POC), a 1% stop vs two wider ones, with and without your trend filter. Replayed on past candles only; no trades were placed."
          );
          for (const chunk of discordChunks(r.out)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err) await notifyDiscord(`⚠️ **Value-area range test didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`);
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(vaMarker, new Date().toISOString());
      }
      if (stfib) {
        logger.info("Running the Supertrend pullback test in the background; results go to Discord");
        const r = await runChild(join(dirname(fileURLToPath(import.meta.url)), "stFibTest.js"), [], process.env);
        if (r.out) {
          logger.info(`Supertrend pullback test results:\n${r.out}`);
          await notifyDiscord(
            "🧪 **Supertrend pullback (your Fib idea) -- backtest** -- after the flip, a limit order at the 0.5 Fib of the swing (stop 0.886, cancelled after 24 candles), six ways to measure the swing (incl. a fast VStop and moving averages), five take-profits, vs entering right at the flip. Replayed on past candles only; no trades were placed."
          );
          for (const chunk of discordChunks(r.out)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err) await notifyDiscord(`⚠️ **Supertrend pullback test didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`);
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(stfibMarker, new Date().toISOString());
      }
      if (ou) {
        logger.info("Running the mean-reversion half-life test in the background; results go to Discord");
        const r = await runChild(join(dirname(fileURLToPath(import.meta.url)), "ouTest.js"), [], process.env);
        if (r.out) {
          logger.info(`Mean-reversion half-life test results:\n${r.out}`);
          await notifyDiscord(
            "🧪 **Mean-reversion half-life filter + Kelly sizing -- backtest** -- MRC and value area, only on coins that have been snapping back quickly, vs today; plus the Kelly bet size for each. Replayed on past candles only; no trades were placed and no settings changed."
          );
          for (const chunk of discordChunks(r.out)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err) await notifyDiscord(`⚠️ **Half-life test didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`);
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(ouMarker, new Date().toISOString());
      }
      if (cema) {
        logger.info("Running the Cipher B + EMA test in the background; results go to Discord");
        const r = await runChild(join(dirname(fileURLToPath(import.meta.url)), "cemaTest.js"), [], process.env);
        if (r.out) {
          logger.info(`Cipher B + EMA test results:\n${r.out}`);
          await notifyDiscord(
            "🧪 **Cipher B + 50/200 EMA pullback (your new strategy) -- backtest** -- every Phoenix market on 1h, 4h and 12h candles; stop at the swing (last 5, 10 or 20 candles), take-profit 1.5x, 2x or 3x the risk. Results in R (1R = what one trade risks). Replayed on past candles only; no trades were placed."
          );
          for (const chunk of discordChunks(r.out)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err) await notifyDiscord(`⚠️ **Cipher B + EMA test didn't finish** -- ${r.err.split("\n")[0].slice(0, 400)}`);
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(cemaMarker, new Date().toISOString());
      }
      if (adx) {
        logger.info("Running the ADX check of real trades in the background; results go to Discord");
        const r = await runChild(join(dirname(fileURLToPath(import.meta.url)), "adxTest.js"), [], process.env);
        if (r.out) {
          logger.info(`ADX check results:\n${r.out}`);
          await notifyDiscord("🧪 **Does value area get hit in trends? ADX check of your real trades.** ADX measures trend strength: under 20 is choppy, over 25 is trending, over 40 is a strong trend. Uses your actual trades and Phoenix candles; no trades were placed.");
          for (const chunk of discordChunks(r.out)) await notifyDiscord("```\n" + chunk + "\n```");
        }
        if (r.err) await notifyDiscord(`⚠️ **ADX check didn't finish**: ${r.err.split("\n")[0].slice(0, 400)}`);
        mkdirSync(markerDir, { recursive: true });
        writeFileSync(adxMarker, new Date().toISOString());
      }
    } catch (e) {
      logger.warn("Couldn't post backtest results", {
        error: e instanceof Error ? e.message : String(e),
      });
    } finally {
      running = false;
    }
  })();
}
