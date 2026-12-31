// Strategy allowances (owner's request, 2026-12-31): the bot manages how much
// each strategy may trade with, from that strategy's own results in the
// trade journal.
//
//   Cold: when a strategy's losses since its best point reach ALLOW_WARN_PCT
//   (10) of the account, it is WARNED and DOCKED -- trades at ALLOW_DOCK_MULT
//   (0.5) of normal size. If it keeps losing to ALLOW_CUT_PCT (20) below its
//   best, it is CUT OFF: no new trades (open ones finish normally) and
//   flagged for the owner's review. A docked strategy that climbs back to
//   within ALLOW_RECOVER_PCT (5) of its best gets its full allowance back.
//   A cut-off one stays off until the owner turns it back on
//   (STRATEGY_RESUME, see resumeFromEnv).
//
//   Hot (only with ALLOW_BOOST=true): a strategy in good standing whose last ALLOW_BOOST_TRADES (20)
//   closed trades made ALLOW_BOOST_PCT (10) of the account gets 1.5x size;
//   ALLOW_BOOST2_PCT (20) gets 2x. Needs ALLOW_BOOST_MIN_TRADES (10) trades.
//   Boosted strategies get PRIORITY: other strategies may not use the last
//   PRIORITY_RESERVE_PCT (25) of the account, so a boosted strategy's signal
//   always finds money waiting -- and on a market where two strategies signal
//   at once, the boosted one goes first.
//
// "Size" = the risk per trade (MAX_RISK_PER_TRADE_PCT) and the per-market
// cap (MAX_SINGLE_ASSET_EXPOSURE_PCT), both times the multiplier.
// ALLOWANCES=false turns all of this off (every strategy at 1x).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { config } from "../config.js";
import { logger } from "../logger.js";

const num = (k: string, d: number) => {
  const v = Number(process.env[k]);
  return process.env[k] !== undefined && process.env[k] !== "" && Number.isFinite(v) ? v : d;
};

export const allowanceSettings = {
  on: process.env.ALLOWANCES !== "false",
  // Auto-boost is off unless ALLOW_BOOST=true: on the Dec 1-30 trades, every
  // version with it did worse (strategies got boosted right before cooling off).
  boostOn: process.env.ALLOW_BOOST === "true",
  warnPct: num("ALLOW_WARN_PCT", 10),
  cutPct: num("ALLOW_CUT_PCT", 20),
  dockMult: num("ALLOW_DOCK_MULT", 0.5),
  recoverPct: num("ALLOW_RECOVER_PCT", 5),
  boostTrades: Math.max(1, Math.round(num("ALLOW_BOOST_TRADES", 20))),
  boostMinTrades: Math.max(1, Math.round(num("ALLOW_BOOST_MIN_TRADES", 10))),
  boostPct: num("ALLOW_BOOST_PCT", 10),
  boost2Pct: num("ALLOW_BOOST2_PCT", 20),
  boostMult: num("ALLOW_BOOST_MULT", 1.5),
  boost2Mult: num("ALLOW_BOOST2_MULT", 2),
  reservePct: num("PRIORITY_RESERVE_PCT", 25),
};

export type Level = "normal" | "docked" | "cut";

export interface StratState {
  level: Level;
  /** boosted now (kept between cycles so it doesn't flicker on and off around the line) */
  boosted?: boolean;
  /** only closed trades after this time (unix s) count -- moved forward when the owner turns a strategy back on */
  since: number;
  changedAt: number;
}

interface FileState {
  strategies: Record<string, StratState>;
  lastResume?: string;
}

export interface ClosedTrade {
  strategy: string;
  closedAt: number;
  pnlUsd: number;
}

export interface Standing {
  strategy: string;
  level: Level;
  mult: number;
  boosted: boolean;
  trades: number;
  /** P&L since `since`, its best point, and the drop from that best (in $ and % of the account) */
  pnlUsd: number;
  peakUsd: number;
  dropUsd: number;
  dropPct: number;
  /** last ALLOW_BOOST_TRADES trades */
  recentUsd: number;
  recentPct: number;
  recentN: number;
}

export interface Change {
  strategy: string;
  from: Level | "boost" | "normal-size";
  to: Level | "boost" | "normal-size";
  standing: Standing;
}

const DIR = join(homedir(), ".vulcan");
const FILE = process.env.ALLOWANCE_FILE || join(existsSync(DIR) ? DIR : process.cwd(), `trading-bot-allowance-${config.mode}.json`);

function load(): FileState {
  try {
    if (existsSync(FILE)) {
      const x = JSON.parse(readFileSync(FILE, "utf8")) as FileState;
      if (x && typeof x.strategies === "object") return x;
    }
  } catch (err) {
    logger.warn("Couldn't read the strategy allowance file -- starting fresh", { error: String(err) });
  }
  return { strategies: {} };
}

let state: FileState = load();
let lastStanding = new Map<string, Standing>();

function save() {
  try {
    writeFileSync(`${FILE}.tmp`, JSON.stringify(state, null, 1));
    renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    logger.warn("Couldn't save the strategy allowance file", { error: String(err) });
  }
}

/** Pure: a strategy's standing from its closed trades (sorted by close time) and the account value. */
export function standingOf(strategy: string, st: StratState, trades: ClosedTrade[], equityUsd: number): Standing {
  const s = allowanceSettings;
  const mine = trades.filter((t) => t.strategy === strategy && t.closedAt > st.since).sort((a, b) => a.closedAt - b.closedAt);
  let cum = 0;
  let peak = 0;
  for (const t of mine) {
    cum += t.pnlUsd;
    peak = Math.max(peak, cum);
  }
  const eq = Math.max(1, equityUsd);
  const recent = mine.slice(-s.boostTrades);
  const recentUsd = recent.reduce((a, t) => a + t.pnlUsd, 0);
  const recentPct = (100 * recentUsd) / eq;
  // On at ALLOW_BOOST_PCT; once on, it stays on until recent results fall below half of that.
  const boosted = s.boostOn && st.level === "normal" && mine.length >= s.boostMinTrades && recentPct >= (st.boosted ? s.boostPct / 2 : s.boostPct);
  const mult =
    st.level === "cut" ? 0 : st.level === "docked" ? s.dockMult : boosted ? (recentPct >= s.boost2Pct ? s.boost2Mult : s.boostMult) : 1;
  return {
    strategy,
    level: st.level,
    mult,
    boosted: boosted && mult > 1,
    trades: mine.length,
    pnlUsd: cum,
    peakUsd: peak,
    dropUsd: peak - cum,
    dropPct: (100 * (peak - cum)) / eq,
    recentUsd,
    recentPct,
    recentN: recent.length,
  };
}

/** Pure: the next level for a standing (one step at a time). */
export function nextLevel(s: Standing): Level {
  const a = allowanceSettings;
  if (s.level === "normal" && s.dropPct >= a.warnPct) return "docked";
  if (s.level === "docked" && s.dropPct >= a.cutPct) return "cut";
  if (s.level === "docked" && s.dropPct <= a.recoverPct) return "normal";
  return s.level;
}

/**
 * Turn strategies back on after review: STRATEGY_RESUME holds the names
 * (any text containing them, e.g. "valuearea 12/31"). It acts once per new
 * value, so leaving it set does not keep resetting a strategy that gets
 * cut again later -- change the text (a new date) to resume it again.
 * A resumed strategy starts a clean slate: only trades after now count.
 */
export function resumeFromEnv(now = Math.floor(Date.now() / 1000)): string[] {
  const v = (process.env.STRATEGY_RESUME ?? "").trim();
  if (!v || v === state.lastResume) return [];
  const words = v.toLowerCase().split(/[^a-z0-9]+/);
  const resumed: string[] = [];
  for (const name of config.strategy.strategies) {
    if (!words.includes(name)) continue;
    state.strategies[name] = { level: "normal", since: now, changedAt: now };
    resumed.push(name);
  }
  state.lastResume = v;
  save();
  return resumed;
}

/**
 * Re-work every configured strategy's standing from the journal; returns
 * level changes and boost on/off changes (for Discord). Call once per cycle.
 */
export function updateAllowances(trades: ClosedTrade[], equityUsd: number, now = Math.floor(Date.now() / 1000)): Change[] {
  const changes: Change[] = [];
  if (!allowanceSettings.on) {
    lastStanding = new Map();
    return changes;
  }
  const next = new Map<string, Standing>();
  for (const name of config.strategy.strategies) {
    const st = (state.strategies[name] ??= { level: "normal", since: 0, changedAt: now });
    let s = standingOf(name, st, trades, equityUsd);
    const lvl = nextLevel(s);
    if (lvl !== st.level) {
      const from = st.level;
      st.level = lvl;
      st.changedAt = now;
      s = standingOf(name, st, trades, equityUsd);
      changes.push({ strategy: name, from, to: lvl, standing: s });
      save();
    } else if (!!st.boosted !== s.boosted) {
      changes.push({ strategy: name, from: st.boosted ? "boost" : "normal-size", to: s.boosted ? "boost" : "normal-size", standing: s });
    }
    if (!!st.boosted !== s.boosted) {
      st.boosted = s.boosted;
      save();
    }
    next.set(name, s);
  }
  lastStanding = next;
  return changes;
}

/** The size multiplier for a strategy right now (1 if unknown or allowances are off). 0 = cut off. */
export function allowanceMult(strategy: string | undefined): number {
  if (!allowanceSettings.on || !strategy) return 1;
  return lastStanding.get(strategy)?.mult ?? 1;
}

export function standing(strategy: string): Standing | undefined {
  return lastStanding.get(strategy);
}

export function allStandings(): Standing[] {
  return [...lastStanding.values()];
}

/** Strategies with priority right now (boosted). */
export function priorityStrategies(): string[] {
  return allStandings().filter((s) => s.boosted).map((s) => s.strategy);
}

/**
 * Money other strategies must leave untouched for the boosted ones: the
 * reserve minus what boosted strategies already have committed (their
 * positions and resting orders). 0 when nothing is boosted or the strategy
 * asking is itself boosted.
 */
export function holdBackUsd(strategy: string | undefined, equityUsd: number, committedByStrategy: (s: string) => number): number {
  if (!allowanceSettings.on) return 0;
  const pri = priorityStrategies();
  if (!pri.length || (strategy && pri.includes(strategy))) return 0;
  const reserve = (equityUsd * allowanceSettings.reservePct) / 100;
  const used = pri.reduce((a, s) => a + committedByStrategy(s), 0);
  return Math.max(0, reserve - used);
}

/** Order strategies so boosted ones are checked first on each market (they "trump" the rest). */
export function byPriority<T extends string>(strategies: readonly T[]): T[] {
  const m = (s: T) => allowanceMult(s);
  return [...strategies].sort((a, b) => m(b) - m(a));
}

const money = (x: number) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;
const multTxt = (m: number) => (m === 0 ? "off" : `${+m.toFixed(2)}x`);

/** One line per strategy, for Discord and the logs. */
export function describe(s: Standing): string {
  const lvl = s.level === "cut" ? "⛔ CUT OFF (needs your review)" : s.level === "docked" ? "⚠️ docked" : s.boosted ? "🔥 boosted, priority" : "✅ normal";
  const risk = config.risk.maxRiskPerTradePct * s.mult;
  return `**${s.strategy}**: ${lvl}, ${multTxt(s.mult)} size (${+risk.toFixed(2)}% risk per trade). ${s.trades} trades counted, ${money(s.pnlUsd)}; ${s.dropPct >= 0.05 ? `${s.dropPct.toFixed(1)}% of the account below its best` : "at its best"}; last ${s.recentN}: ${money(s.recentUsd)} (${s.recentPct >= 0 ? "+" : ""}${s.recentPct.toFixed(1)}%)`;
}

/** The Discord message for a change. */
export function changeMessage(c: Change): string {
  const s = c.standing;
  const a = allowanceSettings;
  if (c.to === "docked")
    return `⚠️ **${c.strategy} warning: docked to ${multTxt(a.dockMult)} size.** It has lost ${s.dropPct.toFixed(1)}% of the account ($${s.dropUsd.toFixed(2)}) since its best point. It keeps trading at reduced size; it gets its full allowance back if it recovers to within ${a.recoverPct}% of its best, and is cut off at ${a.cutPct}%.\n${describe(s)}`;
  if (c.to === "cut")
    return `⛔ **${c.strategy} CUT OFF and flagged for your review.** It has now lost ${s.dropPct.toFixed(1)}% of the account ($${s.dropUsd.toFixed(2)}) since its best point. No new ${c.strategy} trades; any open ones finish normally. To turn it back on after you've looked: Render -> Phoenix-Trading-Bot -> Environment, set STRATEGY_RESUME to \`${c.strategy} ${new Date().toLocaleDateString("en-US", { timeZone: config.displayTimezone })}\` (it starts with a clean slate). Or take it out of STRATEGY.\n${describe(s)}`;
  if (c.from === "docked" && c.to === "normal") return `✅ **${c.strategy} recovered: full allowance back.**\n${describe(s)}`;
  if (c.to === "boost") return `🔥 **${c.strategy} boosted to ${multTxt(s.mult)} size, with priority.** Its last ${s.recentN} trades made ${s.recentPct.toFixed(1)}% of the account. Other strategies leave ${a.reservePct}% of the account free for it.\n${describe(s)}`;
  if (c.from === "boost") return `**${c.strategy} back to normal size.** Its last ${s.recentN} trades made ${s.recentPct.toFixed(1)}% of the account (a boost stays on above ${a.boostPct / 2}%).\n${describe(s)}`;
  return describe(s);
}

/** For tests. */
export function _resetForTest(st: FileState = { strategies: {} }) {
  state = st;
  lastStanding = new Map();
}
