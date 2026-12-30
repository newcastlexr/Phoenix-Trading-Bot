import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OpenPosition } from "./types.js";
import { config } from "./config.js";
import { logger } from "./logger.js";

/**
 * The trade journal behind the dashboard (owner's request, 2026-12-03):
 * every trade the bot opens and closes, account value over time, and the
 * open positions, kept on the persistent disk beside the wallet and sent
 * to the owner's Google Drive through an Apps Script web app
 * (DASHBOARD_URL + DASHBOARD_KEY), where the dashboard reads it.
 *
 * Prices: the bot's own closes use the price it closed at. When Phoenix
 * closes a position by itself (stop or take-profit order), the bot only
 * notices it's gone, so the exit is put at that order's price -- the stop
 * or target nearest the last price it saw -- and marked estimated. Fees
 * are estimated at the taker rate on both sides. Account value comes
 * straight from Phoenix, so the account chart is exact either way.
 */

export interface JLeg {
  t: number; // unix seconds
  price: number;
  sizeUsd: number; // position value closed by this leg, at its price
  pnlUsd: number; // after estimated fees
  kind: string; // take-profit | stop | signal | trend flip | time limit | circuit breaker | other
  reason: string;
  est?: boolean;
}

export interface JTrade {
  id: string;
  market: string;
  side: "long" | "short";
  strategy: string;
  openedAt: number;
  entry: number;
  sizeUsd: number;
  marginUsd: number;
  stop?: number;
  tp?: number;
  legs: JLeg[];
  closedAt?: number;
  exit?: number; // size-weighted exit price
  pnlUsd?: number;
  pnlPct?: number; // on the margin
  kind?: string;
  est?: boolean;
}

export interface Journal {
  version: 1;
  sample?: boolean;
  updatedAt: string;
  mode: string;
  leverage: number;
  strategies: string[];
  account: { equityUsd: number | null; freeUsd: number | null };
  equity: Array<{ t: number; e: number; f: number | null; n: number }>;
  trades: JTrade[];
  open: Array<{
    market: string;
    side: "long" | "short";
    strategy: string;
    openedAt: number;
    entry: number;
    price: number | null;
    sizeUsd: number;
    marginUsd: number;
    stop?: number;
    tp?: number;
    unrealizedUsd: number | null;
  }>;
}

const FEE = (Number(process.env.BACKTEST_TAKER_FEE_PCT) || 0.035) / 100;
const VULCAN_DIR = join(homedir(), ".vulcan");
const FILE = process.env.JOURNAL_FILE || join(existsSync(VULCAN_DIR) ? VULCAN_DIR : process.cwd(), `trading-bot-journal-${config.mode}.json`);
const sec = () => Math.floor(Date.now() / 1000);
const sideOf = (p: OpenPosition): "long" | "short" => (p.side === "bid" ? "long" : "short");
const idOf = (p: OpenPosition) => `${p.market}-${p.openedAt}`;

let j: Journal = load();
const lastPrice = new Map<string, number>();
let dirty = false;
let lastPush = 0;
let pushing = false;

function blank(): Journal {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    mode: config.mode,
    leverage: config.risk.maxLeverage,
    strategies: [...config.strategy.strategies],
    account: { equityUsd: null, freeUsd: null },
    equity: [],
    trades: [],
    open: [],
  };
}

function load(): Journal {
  try {
    if (existsSync(FILE)) {
      const x = JSON.parse(readFileSync(FILE, "utf8")) as Journal;
      if (x && x.version === 1 && Array.isArray(x.trades)) return x;
    }
  } catch (err) {
    logger.warn("Couldn't read the trade journal -- starting a new one", { file: FILE, error: String(err) });
  }
  return blank();
}

function save() {
  j.updatedAt = new Date().toISOString();
  j.mode = config.mode;
  j.leverage = config.risk.maxLeverage;
  j.strategies = [...config.strategy.strategies];
  try {
    writeFileSync(`${FILE}.tmp`, JSON.stringify(j));
    renameSync(`${FILE}.tmp`, FILE); // swapped in whole: a restart mid-write can't damage it
  } catch (err) {
    logger.warn("Couldn't save the trade journal", { error: String(err) });
  }
  dirty = true;
}

function findOpen(p: OpenPosition): JTrade {
  let t = j.trades.find((x) => x.id === idOf(p));
  if (!t) {
    // A position opened before the journal existed: start its record now.
    t = {
      id: idOf(p),
      market: p.market,
      side: sideOf(p),
      strategy: p.strategy ?? "divergence",
      openedAt: Math.floor(p.openedAt / 1000),
      entry: p.entryPrice,
      sizeUsd: p.originalSize * p.entryPrice,
      marginUsd: p.collateralUsd,
      stop: p.stopLossPrice,
      tp: p.finalTakeProfitPrice,
      legs: [],
    };
    j.trades.push(t);
  }
  return t;
}

function legPnl(p: OpenPosition, price: number, tokens: number): number {
  const gross = (p.side === "bid" ? 1 : -1) * tokens * (price - p.entryPrice);
  return gross - FEE * tokens * (p.entryPrice + price);
}

function finish(t: JTrade, closedAt: number) {
  const tot = t.legs.reduce((a, l) => a + l.sizeUsd, 0);
  t.closedAt = closedAt;
  t.exit = tot > 0 ? t.legs.reduce((a, l) => a + l.price * l.sizeUsd, 0) / tot : t.legs.at(-1)?.price;
  t.pnlUsd = t.legs.reduce((a, l) => a + l.pnlUsd, 0);
  t.pnlPct = t.marginUsd > 0 ? (100 * t.pnlUsd) / t.marginUsd : undefined;
  t.kind = t.legs.at(-1)?.kind;
  t.est = t.legs.some((l) => l.est) || undefined;
}

/**
 * The latest trade the journal still has open for this market and side --
 * to take back a position the bot lost track of. Returns the record and the
 * exact open time (ms) its id carries, so the journal keeps one record.
 */
export function journalOpenTrade(market: string, side: "bid" | "ask"): { t: JTrade; openedAtMs: number } | null {
  const want = side === "bid" ? "long" : "short";
  for (let k = j.trades.length - 1; k >= 0; k--) {
    const t = j.trades[k];
    if (t.market !== market || t.side !== want || t.closedAt !== undefined) continue;
    const ms = Number(t.id.slice(market.length + 1));
    return { t, openedAtMs: Number.isFinite(ms) && ms > 0 ? ms : t.openedAt * 1000 };
  }
  return null;
}

/**
 * Trades the journal still has open but Phoenix no longer does (they closed
 * while the bot wasn't tracking them, or by hand): mark them closed now, exit
 * price unknown, so they stop showing as open and stop blocking new setups.
 */
export function journalCloseStale(stillOpen: (market: string, side: "long" | "short") => boolean): string[] {
  const closed: string[] = [];
  for (const t of j.trades) {
    if (t.closedAt !== undefined || stillOpen(t.market, t.side)) continue;
    t.closedAt = sec();
    t.kind = "closed (not tracked)";
    t.est = true;
    closed.push(`${t.market} ${t.side}`);
  }
  if (closed.length) save();
  return closed;
}

/** Was the bot in a trade on this market at any moment between tFrom and tTo (unix seconds)? */
export function journalInTradeBetween(market: string, tFrom: number, tTo: number): boolean {
  return j.trades.some((t) => t.market === market && t.openedAt < tTo && (t.closedAt === undefined || t.closedAt >= tFrom));
}

/** A position the bot just opened. */
export function journalOpen(p: OpenPosition) {
  const t = findOpen(p);
  t.sizeUsd = p.originalSize * p.entryPrice;
  t.marginUsd = p.collateralUsd;
  t.stop = p.stopLossPrice;
  t.tp = p.finalTakeProfitPrice;
  save();
}

/** Part of a position closed (tokens = how much). */
export function journalLeg(p: OpenPosition, price: number, tokens: number, kind: string, reason: string, est = false) {
  const t = findOpen(p);
  t.legs.push({ t: sec(), price, sizeUsd: tokens * price, pnlUsd: legPnl(p, price, tokens), kind, reason: reason.slice(0, 300), ...(est ? { est } : {}) });
  save();
}

/** The rest of a position closed. */
export function journalClose(p: OpenPosition, price: number, kind: string, reason: string, est = false) {
  const t = findOpen(p);
  t.legs.push({ t: sec(), price, sizeUsd: p.size * price, pnlUsd: legPnl(p, price, p.size), kind, reason: reason.slice(0, 300), ...(est ? { est } : {}) });
  finish(t, sec());
  save();
}

/** Phoenix closed it by itself (stop or take-profit order): estimate where. */
export function journalClosedOnPhoenix(p: OpenPosition) {
  if (j.trades.find((x) => x.id === idOf(p))?.closedAt !== undefined) return; // already recorded (e.g. a position restored from the backup)
  const last = lastPrice.get(p.market) ?? p.entryPrice;
  const levels: Array<{ price: number; kind: string }> = [{ price: p.stopLossPrice, kind: "stop" }];
  if (p.finalTakeProfitPrice !== undefined) levels.push({ price: p.finalTakeProfitPrice, kind: "take-profit" });
  const hit = levels.sort((a, b) => Math.abs(a.price - last) - Math.abs(b.price - last))[0];
  journalClose(p, hit.price, hit.kind, `closed on Phoenix by its ${hit.kind} order (price estimated)`, true);
}

/** Phoenix's first take-profit filled (the position shrank). */
export function journalPartialOnPhoenix(p: OpenPosition, tokens: number) {
  journalLeg(p, p.partialTakeProfitPrice ?? lastPrice.get(p.market) ?? p.entryPrice, tokens, "take-profit", "first take-profit filled on Phoenix", p.partialTakeProfitPrice === undefined);
}

export function journalPrice(market: string, price: number) {
  if (Number.isFinite(price) && price > 0) lastPrice.set(market, price);
}

/**
 * Once a cycle: account value (every 15 minutes kept; older than 7 days
 * thinned to hourly, 180 days kept) and the open positions as they stand.
 */
export function journalCycle(equityUsd: number, freeUsd: number | null, open: OpenPosition[], unrealized: Map<string, number>) {
  const now = sec();
  j.account = { equityUsd, freeUsd };
  j.open = open.map((p) => {
    const price = lastPrice.get(p.market) ?? null;
    const u = unrealized.get(p.market);
    return {
      market: p.market,
      side: sideOf(p),
      strategy: p.strategy ?? "divergence",
      openedAt: Math.floor(p.openedAt / 1000),
      entry: p.entryPrice,
      price,
      sizeUsd: p.size * (price ?? p.entryPrice),
      marginUsd: p.collateralUsd,
      stop: p.stopLossPrice,
      tp: p.finalTakeProfitPrice,
      unrealizedUsd: u !== undefined && Number.isFinite(u) ? u : price !== null ? (p.side === "bid" ? 1 : -1) * p.size * (price - p.entryPrice) : null,
    };
  });
  const last = j.equity.at(-1);
  if (!last || now - last.t >= 15 * 60) {
    j.equity.push({ t: now, e: +equityUsd.toFixed(2), f: freeUsd === null ? null : +freeUsd.toFixed(2), n: open.length });
    const weekAgo = now - 7 * 86400;
    const keepFrom = now - 180 * 86400;
    let lastHour = -1;
    j.equity = j.equity.filter((x) => {
      if (x.t < keepFrom) return false;
      if (x.t >= weekAgo) return true;
      const h = Math.floor(x.t / 3600);
      if (h === lastHour) return false;
      lastHour = h;
      return true;
    });
  }
  save();
  void pushIfDue();
}

/** Send the journal to the dashboard: right after a trade event, else every 5 minutes. */
export async function pushIfDue(force = false) {
  const url = process.env.DASHBOARD_URL;
  const key = process.env.DASHBOARD_KEY;
  if (!url || !key || pushing) return;
  const now = Date.now();
  const tradeEvent = dirty && j.trades.some((t) => (t.closedAt ?? t.openedAt) * 1000 > lastPush);
  if (!force && !tradeEvent && now - lastPush < 5 * 60 * 1000) return;
  pushing = true;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ key, journal: j }),
      redirect: "follow",
      signal: AbortSignal.timeout(30000),
    });
    const text = (await res.text()).slice(0, 200);
    if (!res.ok || !text.startsWith("ok")) throw new Error(`HTTP ${res.status}: ${text}`);
    lastPush = now;
    dirty = false;
  } catch (err) {
    lastPush = now - 4 * 60 * 1000; // try again in about a minute
    logger.warn("Couldn't send the trade journal to the dashboard", { error: err instanceof Error ? err.message : String(err) });
  } finally {
    pushing = false;
  }
}

/**
 * One-off clean-up (owner's request, 2026-12-30): trades the journal got from
 * the size-0 isolated-row bug -- a long limit order read as filled while it
 * was still resting (the bot cancelled it in the same moment), "closed" a
 * minute later. Never real positions. Matched from the logs: every long
 * "Limit entry filled" with partial=false logged together with a cancel of
 * that market's order, Dec 27-30. Removed by exact id, once (marker file).
 */
const PHANTOM_IDS = ["QCOM-1798372572482", "SUI-1798372762446", "MET-1798372950477", "META-1798385454779", "PLTR-1798387348490", "ANT-1798387539147", "JUP-1798399632836", "NEAR-1798399823898", "VVV-1798400015574", "GOOGL-1798485328723", "META-1798485508873", "PLTR-1798485691214", "ZEC-1798491680753", "SNDK-1798491863808", "ORCA-1798492045942", "TSM-1798492228500", "JTO-1798495289376", "LIT-1798517260863", "DELL-1798517444298", "GOOGL-1798517626292", "TSLA-1798517809775", "HYPE-1798592667359", "MU-1798592760431", "LIT-1798592947124", "QCOM-1798608283391", "BABA-1798608468283", "WLD-1798608656869", "ETH-1798608817044", "ORCA-1798609641900", "BTC-1798640357032", "SUI-1798640517293", "LIT-1798640705378", "AMD-1798640891966"];
export function journalRemovePhantoms(): number {
  const marker = join(VULCAN_DIR, "journal-phantoms-removed-2026-12-30");
  if (existsSync(marker)) return 0;
  const ids = new Set(PHANTOM_IDS);
  const before = j.trades.length;
  j.trades = j.trades.filter((t) => !ids.has(t.id));
  const removed = before - j.trades.length;
  if (removed) save();
  try {
    writeFileSync(marker, new Date().toISOString());
  } catch {
    /* the journal still saved; it would just check again next start (a no-op) */
  }
  logger.info("Removed phantom limit-order trades from the journal", { removed });
  return removed;
}

/** For tests. */
export function journalSnapshot(): Journal {
  return j;
}
