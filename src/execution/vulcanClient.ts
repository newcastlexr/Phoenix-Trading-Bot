import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { candlesNeeded, config } from "../config.js";
import { logger } from "../logger.js";
import type { Candle, Side } from "../types.js";
import { marginForNotional } from "../risk/riskManager.js";

const execFileAsync = promisify(execFile);

/**
 * Thin wrapper around the `vulcan` CLI (github.com/Ellipsis-Labs/vulcan-cli),
 * Phoenix Perpetuals' own official agent-facing tool. This replaces the
 * hand-rolled Rise SDK + @solana/kit client this bot started with: every
 * method below calls a documented `vulcan` subcommand with `-o json` and
 * parses its envelope, instead of guessing wire-level SDK behavior.
 *
 * Field names below were verified against real `vulcan ... -o json` output
 * during setup (see the "Verified against live output" note at the bottom
 * of each method, where present) -- not just the docs. If a future vulcan
 * release renames a field, the defensive `??` chains here will throw a
 * clear "unexpected shape" error rather than silently reading `undefined`.
 */

export class VulcanError extends Error {
  constructor(
    public category: string,
    public code: string,
    message: string,
    public retryable: boolean
  ) {
    super(message);
  }
}

interface VulcanEnvelope<T> {
  ok: boolean;
  data?: T;
  meta?: unknown;
  error?: { category: string; code: string; message: string; retryable: boolean };
}

async function runVulcan<T = unknown>(args: string[]): Promise<T> {
  const fullArgs = [...args, "-o", "json"];
  let stdout: string;
  try {
    const result = await execFileAsync(config.vulcanBin, fullArgs, {
      env: process.env,
      maxBuffer: 10 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (err) {
    // vulcan exits non-zero on failure but still writes a JSON error
    // envelope to stdout -- recover it from the exec error instead of
    // treating a non-zero exit as "no output".
    const execErr = err as { stdout?: string; message?: string };
    stdout = execErr.stdout ?? "";
    if (!stdout.trim()) {
      throw new Error(`vulcan ${fullArgs.join(" ")} failed with no output: ${execErr.message ?? String(err)}`);
    }
  }

  let envelope: VulcanEnvelope<T>;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    throw new Error(`vulcan ${fullArgs.join(" ")} did not return valid JSON:\n${stdout.slice(0, 1000)}`);
  }

  if (!envelope.ok) {
    const e = envelope.error ?? { category: "internal", code: "UNKNOWN", message: "Unknown error shape", retryable: false };

    // DECRYPT_FAILED is deterministic, not a transient glitch: it means
    // VULCAN_WALLET_PASSWORD doesn't exactly match the password the stored
    // wallet was encrypted with. Read-only commands (margin status, position
    // list, candles) never decrypt the wallet, so a wrong password stays
    // invisible until the first trade -- which then fails every time.
    // Found in practice: a password containing `$` was silently shortened
    // on its way into the Render environment. Use letters and digits only.
    const hint =
      e.code === "DECRYPT_FAILED"
        ? " -- VULCAN_WALLET_PASSWORD does not match this wallet's password (check for stray spaces, or `$`/`!` characters being altered)"
        : "";

    // Prefix with the exact command that failed -- without this, every
    // failure (wallet decryption, market-data lookup, order placement,
    // etc.) looks identical in the logs and there's no way to tell which
    // step actually triggered it.
    throw new VulcanError(e.category, e.code, `[vulcan ${fullArgs.join(" ")}] ${e.message}${hint}`, e.retryable);
  }
  return envelope.data as T;
}

function firstDefined<T>(...vals: (T | undefined)[]): T | undefined {
  return vals.find((v) => v !== undefined);
}

function toCandle(raw: Record<string, unknown>): Candle {
  const time = firstDefined(raw.time, raw.timestamp, raw.t) as number | string | undefined;
  const open = firstDefined(raw.open, raw.o);
  const high = firstDefined(raw.high, raw.h);
  const low = firstDefined(raw.low, raw.l);
  const close = firstDefined(raw.close, raw.c);
  const volume = firstDefined(raw.volume, raw.v) ?? 0;

  if (time === undefined || open === undefined || high === undefined || low === undefined || close === undefined) {
    throw new Error(`Unexpected candle shape from vulcan: ${JSON.stringify(raw)}`);
  }

  // vulcan's candle `time` comes back as a non-ISO string with no timezone
  // (e.g. "2026-10-17 21:15", verified against real output) -- Date.parse's
  // handling of that shape is implementation-defined, so parse it
  // explicitly as UTC instead of trusting it to guess.
  const timeSeconds =
    typeof time === "number"
      ? Math.floor(time > 1e12 ? time / 1000 : time)
      : Math.floor(Date.parse(time.includes("T") ? time : `${time.replace(" ", "T")}Z`) / 1000);

  return {
    time: timeSeconds,
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    volume: Number(volume),
  };
}

/** Number from a JSON value that may be a number or a numeric string (possibly with a unit suffix). */
function toNumber(v: unknown): number {
  return typeof v === "number" ? v : parseFloat(String(v ?? ""));
}

/**
 * "NBIS [iso]" -> "NBIS". vulcan's position list marks isolated-margin rows
 * with a " [iso]" suffix on the symbol (stated in vulcan's own built-in
 * tool docs), while every order/close command and this bot's config use
 * the bare ticker. Comparing the raw symbol made every isolated position
 * look closed one cycle after it opened, so the bot forgot it and bought
 * again -- three stacked NBIS buys on its first live trade.
 */
export function normalizeSymbol(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s*\[[^\]]*\]\s*$/, "")
    .trim()
    .toUpperCase();
}

function toPositionSide(raw: Record<string, unknown>): Side {
  // vulcan spells sides "Long"/"Short" -- compare case-insensitively.
  const sideField = String(raw.side ?? "").toLowerCase();
  if (sideField === "long" || sideField === "buy" || sideField === "bid") return "bid";
  if (sideField === "short" || sideField === "sell" || sideField === "ask") return "ask";
  // Fall back to sign of a signed size field if `side` itself isn't present.
  const size = toNumber(firstDefined(raw.size, raw.size_tokens, raw.base_size) ?? 0);
  return size >= 0 ? "bid" : "ask";
}

/**
 * Position objects don't carry a notional field directly (verified against
 * real `vulcan paper positions` output: just size_tokens/size_lots +
 * entry_price/mark_price) -- derive USD notional from size * price instead
 * of assuming a field that isn't there.
 */
function toPositionSizeUsd(raw: Record<string, unknown>): number {
  const direct = firstDefined(raw.notional, raw.notional_usd, raw.notional_usdc, raw.size_usd, raw.position_value);
  if (direct !== undefined) return Math.abs(toNumber(direct));
  const sizeTokens = toNumber(firstDefined(raw.size_tokens, raw.size, raw.base_size) ?? 0);
  const price = toNumber(firstDefined(raw.entry_price, raw.entry, raw.mark_price, raw.mark) ?? 0);
  return Math.abs(sizeTokens * price);
}

/**
 * Parses `vulcan position list` / `vulcan paper positions` output. Throws on
 * anything it doesn't recognize instead of returning [] -- an empty list
 * reads as "nothing is open", which makes the bot forget real positions and
 * buy again. A thrown error just fails the cycle, which is the safe outcome.
 */
/** A resting order on Phoenix (or the paper ledger). */
export interface OpenOrder {
  orderId: string;
  market: string;
  side: Side;
  price: number;
  /** Tokens still unfilled. */
  sizeRemaining: number;
  reduceOnly: boolean;
  isStopLoss: boolean;
  isTakeProfit: boolean;
}

/** An entry order: not a take-profit/stop trigger and not reduce-only. */
export const isEntryOrder = (o: OpenOrder) => !o.reduceOnly && !o.isStopLoss && !o.isTakeProfit;

/**
 * `vulcan trade orders -o json` (verified 2026-12-19): data.orders[] with
 * subaccount_index, symbol, side "Buy"/"Sell", order_id, price and
 * size_remaining as decimal strings, reduce_only, is_stop_loss,
 * is_take_profit. Paper's shape isn't verified -- read defensively.
 */
export function parseOrderList(data: unknown): OpenOrder[] {
  const d = data as Record<string, unknown> | unknown[] | null;
  const rows = (Array.isArray(d) ? d : ((d as Record<string, unknown>)?.orders ?? (d as Record<string, unknown>)?.open_orders ?? [])) as Array<Record<string, unknown>>;
  if (!Array.isArray(rows)) return [];
  const out: OpenOrder[] = [];
  for (const r of rows) {
    const id = firstDefined(r.order_id, r.orderId, r.id, r.client_order_id);
    const sym = firstDefined(r.symbol, r.market);
    const sideRaw = String(firstDefined(r.side, r.direction) ?? "").toLowerCase();
    if (id === undefined || sym === undefined) continue;
    out.push({
      orderId: String(id),
      market: String(sym).replace(/\s*\[iso\]\s*$/i, "").trim(),
      side: sideRaw.startsWith("b") || sideRaw === "bid" || sideRaw === "long" ? "bid" : "ask",
      price: Number(firstDefined(r.price, r.limit_price) ?? NaN),
      sizeRemaining: Number(firstDefined(r.size_remaining, r.remaining, r.size, r.tokens) ?? NaN),
      reduceOnly: Boolean(r.reduce_only ?? r.reduceOnly ?? false),
      isStopLoss: Boolean(r.is_stop_loss ?? r.isStopLoss ?? false),
      isTakeProfit: Boolean(r.is_take_profit ?? r.isTakeProfit ?? false),
    });
  }
  return out;
}

export interface LivePosition {
  market: string;
  side: Side;
  sizeUsd: number;
  /** Open size in base-asset tokens (absolute), NaN if the row had no size field. */
  sizeTokens: number;
  /** Decimal places vulcan prints the size with ("0.200" -> 3) -- the market's lot precision. */
  sizeDecimals: number;
  /** Isolated positions: the collateral actually sitting in the position's subaccount, per Phoenix. */
  collateralUsd?: number;
  /** True for isolated-margin rows ("SYMBOL [iso]" / subaccount_index > 0). */
  isolated: boolean;
  unrealizedPnlUsd: number;
}

/**
 * Real account value = main (cross) account + every isolated position's
 * own subaccount (its collateral + unrealized PnL). `margin status` only
 * reports the main account, so each isolated trade's margin vanished from
 * "equity": with three ~$6.50-margin trades open the bot saw ~$80 of a
 * ~$100 account. That shrank every new trade's size, and opening a few
 * trades could trip the drawdown circuit breaker with no actual loss.
 * Cross positions' PnL is already inside the main account's value.
 */
export function totalAccountValueUsd(crossPortfolioValue: number, positions: LivePosition[]): number {
  return positions.reduce(
    (sum, p) => (p.isolated && p.collateralUsd !== undefined ? sum + p.collateralUsd + (Number.isFinite(p.unrealizedPnlUsd) ? p.unrealizedPnlUsd : 0) : sum),
    crossPortfolioValue
  );
}

/**
 * Splits off rows with an explicit size of zero. Phoenix lists the isolated
 * margin account behind a resting limit order as a "position" of size 0 with
 * no side, which used to read as a long: the bot then thought its long limit
 * orders had filled at once (and cancelled them), and flagged short ones as
 * untracked positions. A row with no size field at all is kept (unknown).
 */
export function splitEmptyPositions(rows: LivePosition[]): { open: LivePosition[]; empty: LivePosition[] } {
  const isEmpty = (p: LivePosition) => p.sizeTokens === 0;
  return { open: rows.filter((p) => !isEmpty(p)), empty: rows.filter(isEmpty) };
}

export function parsePositionList(data: unknown): LivePosition[] {
  const raw = Array.isArray(data) ? data : (data as Record<string, unknown> | null)?.positions;
  if (!Array.isArray(raw)) {
    throw new Error(`Unexpected position list shape: ${JSON.stringify(data).slice(0, 500)}`);
  }
  return (raw as Record<string, unknown>[]).map((p) => {
    const market = normalizeSymbol(firstDefined(p.symbol, p.market));
    if (!market) throw new Error(`Position row has no symbol: ${JSON.stringify(p).slice(0, 300)}`);
    const rawSize = firstDefined(p.size, p.size_tokens, p.base_size);
    const sizeStr = String(rawSize ?? "");
    const dot = sizeStr.indexOf(".");
    // Real margin behind an isolated position. Can differ from what the
    // bot asked for at entry (live TAO: bot recorded ~$3.10, Phoenix held
    // $6.94 at 3x), and it's what the first take-profit must recover.
    const collateral = toNumber(firstDefined(p.subaccount_collateral, p.initial_margin));
    const rawSymbol = String(firstDefined(p.symbol, p.market) ?? "");
    const subIdx = toNumber(p.subaccount_index);
    const isolated = /\[iso\]/i.test(rawSymbol) || (Number.isFinite(subIdx) && subIdx > 0);
    return {
      isolated,
      unrealizedPnlUsd: toNumber(p.unrealized_pnl),
      market,
      side: toPositionSide(p),
      sizeUsd: toPositionSizeUsd(p),
      sizeTokens: Math.abs(toNumber(rawSize)),
      sizeDecimals: dot >= 0 ? sizeStr.length - dot - 1 : 0,
      collateralUsd: Number.isFinite(collateral) && collateral > 0 ? collateral : undefined,
    };
  });
}

export class VulcanClient {
  /**
   * Cash in the main account that a NEW isolated position can draw on
   * (USDC), from the latest margin status -- or from Phoenix's own
   * "Insufficient parent collateral ... have N quote lots" refusal. Equity
   * counts money already posted as margin and unrealized profit, neither
   * of which can fund a new trade. null = unknown.
   */
  freeCollateralUsd: number | null = null;
  /** Phoenix's own figure from a refused order: trusted over margin status for 10 minutes. */
  private refusedFree: { usd: number; at: number } | null = null;
  noteRefusedFreeCollateral(usd: number): void {
    this.refusedFree = { usd, at: Date.now() };
    this.freeCollateralUsd = usd;
  }

  private get isLive(): boolean {
    return config.mode === "live";
  }

  private walletArgs(): string[] {
    return this.isLive && config.walletName ? ["-w", config.walletName] : [];
  }

  /**
   * Call once at startup. Live mode: registers the trader account if it
   * isn't already (vulcan no-ops safely if it is). Paper mode: initializes
   * the local paper ledger if it doesn't exist yet. Never mixes the two --
   * per Vulcan's own onboarding guidance, paper mode must never touch
   * wallet/registration commands.
   */
  async ensureReady(): Promise<void> {
    if (this.isLive) {
      try {
        await runVulcan(["account", "info", ...this.walletArgs()]);
        logger.info("Trader account already registered");
      } catch (err) {
        if (err instanceof VulcanError && (err.code === "NO_TRADER_ACCOUNT" || err.category === "auth")) {
          logger.info("No trader account found -- registering");
          await runVulcan(["account", "register", "-y", ...this.walletArgs()]);
          logger.info("Trader account registered");
        } else {
          throw err;
        }
      }

      // Prove the wallet actually unlocks before running a single cycle.
      // Nothing else at startup or in a normal "hold" cycle decrypts the
      // wallet, so without this a wrong password only shows up when a real
      // trade signal fires and the order fails. `auth login` is harmless
      // (signs a login challenge, places nothing) and needs the decrypted
      // key. A wrong password is fatal; a network/API hiccup is not.
      try {
        await runVulcan(["auth", "login", ...this.walletArgs()]);
        logger.info("Wallet unlock verified");
      } catch (err) {
        if (err instanceof VulcanError && err.code === "DECRYPT_FAILED") throw err;
        logger.warn("Could not verify wallet unlock at startup (not a password error) -- continuing", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      try {
        await runVulcan(["paper", "status"]);
      } catch (err) {
        if (err instanceof VulcanError && err.code === "PAPER_NOT_INITIALIZED") {
          logger.info("Initializing paper trading account", { balanceUsd: config.paperStartingBalanceUsd });
          await runVulcan(["paper", "init", "--balance", String(config.paperStartingBalanceUsd)]);
        } else {
          throw err;
        }
      }
    }
  }

  /**
   * Live: pass this cycle's position list so isolated positions' margin is
   * counted (see totalAccountValueUsd). Without it, only the main account
   * is counted.
   */
  async getEquityUsd(livePositions?: LivePosition[]): Promise<number> {
    if (this.isLive) {
      const data = await runVulcan<Record<string, unknown>>(["margin", "status", ...this.walletArgs()]);
      // Verified against real `vulcan margin status -o json` output on a
      // freshly-funded live account: there's no `equity`/`account_equity`/
      // `total_equity` field at all. `portfolio_value` is collateral +
      // unrealized PnL (confirmed: collateral_balance=100, unrealized_pnl=0,
      // portfolio_value=100 on a flat account with no open positions) --
      // exactly what equity-based risk tracking (circuit breaker, position
      // sizing) needs. Keeping the original guessed names as a fallback in
      // case a future vulcan version adds one of them back.
      const equity = firstDefined(data.portfolio_value, data.equity, data.account_equity, data.total_equity, data.effective_collateral);
      const free = firstDefined(data.collateral_balance, data.free_collateral, data.available_collateral);
      if (free !== undefined && Number.isFinite(Number(free))) this.freeCollateralUsd = Number(free);
      const r = this.refusedFree;
      if (r && Date.now() - r.at < 10 * 60 * 1000)
        this.freeCollateralUsd = this.freeCollateralUsd === null ? r.usd : Math.min(this.freeCollateralUsd, r.usd);
      if (equity === undefined) throw new Error(`Unexpected margin status shape: ${JSON.stringify(data)}`);
      return livePositions ? totalAccountValueUsd(Number(equity), [...livePositions, ...this.emptyIsolatedRows]) : Number(equity);
    } else {
      const data = await runVulcan<Record<string, unknown>>(["paper", "status"]);
      // Verified against real output: `paper init` nests equity under
      // `data.state.equity`, not `data.equity` directly -- `paper status`
      // likely shares that shape (same underlying struct), so check both.
      const state = data.state as Record<string, unknown> | undefined;
      const equity = firstDefined(data.equity, state?.equity, data.balance, state?.balance);
      if (equity === undefined) throw new Error(`Unexpected paper status shape: ${JSON.stringify(data)}`);
      return Number(equity);
    }
  }

  async getRecentCandles(market: string, limitOverride?: number, interval: string = config.candleInterval): Promise<Candle[]> {
    const args = ["market", "candles", market, "--interval", interval, "--limit", String(limitOverride ?? candlesNeeded())];
    let data: unknown;
    try {
      data = await runVulcan<unknown>(args);
    } catch (err) {
      // Read-only, so safe to try once more: a brief network blip reaching
      // Phoenix ("HTTP request failed: error sending request") shouldn't
      // cost a market its check. Not for "input" errors (bad symbol/limit).
      if (err instanceof VulcanError && err.category === "input") throw err;
      await new Promise((r) => setTimeout(r, 2000));
      data = await runVulcan<unknown>(args);
    }
    const raw = Array.isArray(data) ? data : ((data as Record<string, unknown>)?.candles as unknown[]) ?? [];
    return (raw as Record<string, unknown>[]).map(toCandle);
  }

  async getCurrentPrice(market: string): Promise<number> {
    const data = await runVulcan<Record<string, unknown>>(["market", "ticker", market]);
    const price = firstDefined(data.mark_price, data.mid_price, data.oracle_price);
    if (price === undefined) throw new Error(`Unexpected ticker shape: ${JSON.stringify(data)}`);
    return Number(price);
  }

  /** Returns the current funding rate as a plain fraction (e.g. 0.0001 = 1bp per funding period), or null if unavailable. */
  async getFundingRate(market: string): Promise<number | null> {
    const data = await runVulcan<Record<string, unknown>>(["market", "ticker", market]);
    const rate = data.funding_rate;
    return rate === undefined ? null : Number(rate);
  }

  /**
   * Opens a position sized in USD notional -- vulcan resolves notional to
   * base lots internally, so no tick/lot math lives in this codebase
   * anymore. Live orders attach native on-chain TP/SL via --tp/--sl
   * (survives this process dying). Paper orders can't attach bracket
   * TP/SL (documented v1 limitation of `vulcan paper`) -- main.ts polls
   * price against the stored stop/target each cycle for paper positions.
   */
  /**
   * Opens a position. No native --tp is attached: take-profit is a
   * two-stage bot-managed exit (see main.ts / reducePosition below), and
   * Vulcan's own --tp is a single price per order in both paper and live
   * (verified against real `vulcan trade market-buy/sell --help` and
   * `vulcan paper buy --help` output), so it can't express that split.
   * --sl is still a native on-chain bracket in live mode, unchanged.
   */
  async openPosition(params: {
    market: string;
    side: Side; // "bid" = buy/long, "ask" = sell/short
    sizeUsd: number;
    stopLossPriceUsd?: number;
  }): Promise<void> {
    const direction = params.side === "bid" ? "buy" : "sell";
    if (this.isLive) {
      const args = [
        "trade",
        `market-${direction}`,
        params.market,
        "--notional-usdc",
        String(params.sizeUsd),
        "-y",
        ...this.walletArgs(),
      ];
      if (params.stopLossPriceUsd !== undefined) args.push("--sl", String(params.stopLossPriceUsd));
      // Isolated margin: collateral is sized so notional/collateral equals
      // MAX_LEVERAGE, making that config value an actually-enforced leverage
      // cap (previously just a bot-side sanity check with no real lever to
      // pull, since cross-margin orders don't take a leverage parameter --
      // isolated collateral is what Phoenix actually uses to set it).
      if (config.isolatedMargin) {
        const collateralUsd = marginForNotional(params.sizeUsd); // position / leverage + fee cushion
        args.push("--isolated", "--collateral", collateralUsd.toFixed(2));
      }
      const result = await runVulcan(args);
      logger.info("Opened live position", { ...params, result, isolatedMargin: config.isolatedMargin });
    } else {
      const result = await runVulcan([
        "paper",
        direction,
        params.market,
        "--notional-usdc",
        String(params.sizeUsd),
        "--type",
        "market",
      ]);
      logger.info("Opened paper position", { ...params, result });
    }
  }

  /** Closes an entire open position at market. */
  async closePosition(market: string, side: Side, sizeUsd: number): Promise<void> {
    if (this.isLive) {
      await runVulcan(["position", "close", market, "-y", ...this.walletArgs()]);
    } else {
      // No "paper position close" command -- flatten with an opposite-side market order sized to the position.
      const direction = side === "bid" ? "sell" : "buy";
      await runVulcan(["paper", direction, market, "--notional-usdc", String(sizeUsd), "--type", "market"]);
    }
  }

  /**
   * Closes part of an open position -- the partial take-profit exit.
   * Live mode marks the order --reduce-only so it can only shrink the
   * existing position, never flip or add to it (not yet verified against
   * a real fill with --isolated collateral still attached -- worth
   * watching the first time this fires once you're live). Paper mode has
   * no reduce-only flag (verified against real `vulcan paper buy/sell
   * --help` output), so a partial paper close is just a smaller
   * opposite-side order -- the same mechanism the full close already uses.
   */
  async reducePosition(market: string, side: Side, reduceSizeUsd: number): Promise<void> {
    const direction = side === "bid" ? "sell" : "buy"; // opposite side reduces the position
    if (this.isLive) {
      // Proven broken for isolated positions: this order went to the main
      // (cross) account and OPENED A SHORT instead of reducing the isolated
      // long (live NEAR, 2026-10-20). Live take-profits are Phoenix orders
      // now (setTakeProfitLevels); refuse rather than repeat that.
      throw new Error(
        `reducePosition is disabled in live mode -- a reduce-only market ${direction} doesn't reach isolated positions; use setTakeProfitLevels or position close`
      );
    }
    const result = await runVulcan([
      "paper",
      direction,
      market,
      "--notional-usdc",
      String(reduceSizeUsd),
      "--type",
      "market",
    ]);
    logger.info("Partially closed paper position", { market, side, reduceSizeUsd, result });
  }

  async cancelAllOrders(market: string): Promise<void> {
    if (this.isLive) {
      await runVulcan(["trade", "cancel-all", market, "-y", ...this.walletArgs()]);
    } else {
      await runVulcan(["paper", "cancel-all", market]);
    }
  }

  /**
   * Authoritative open-position snapshot, straight from Phoenix (live) or
   * the local paper ledger -- used each cycle to reconcile this process's
   * in-memory `openPositions` array, since a native on-chain TP/SL fill
   * (live) closes a position without this process's own state knowing.
   */
  /**
   * Live only: places take-profit orders on Phoenix itself for an existing
   * position via `vulcan trade set-tpsl --tp-level PRICE[:TOKENS]` -- one
   * level per exit stage. Verified with a dry run against a real isolated
   * TAO long: vulcan found the isolated position on its own and built one
   * reduce order per level. Leaves the stop-loss attached at entry alone.
   *
   * This replaces the bot-managed partial exit, which sent a plain
   * `--reduce-only` market sell with no --isolated: it went to the main
   * (cross) account, found no position there, and opened a SHORT instead
   * of reducing the isolated long (live NEAR, 2026-10-20).
   */
  async setTakeProfitLevels(market: string, levels: Array<{ price: number; tokens?: string }>): Promise<unknown> {
    const args = ["trade", "set-tpsl", market];
    for (const l of levels) {
      const price = String(Number(l.price.toPrecision(8))); // strip float noise; vulcan snaps to tick
      args.push("--tp-level", l.tokens === undefined ? price : `${price}:${l.tokens}`);
    }
    args.push("-y", ...this.walletArgs());
    const result = await runVulcan(args);
    logger.info("Placed take-profit orders on Phoenix", { market, levels, result });
    return result;
  }

  private lotDecimals = new Map<string, number>();

  /** Base-lot decimals for a market (`market info`: base_lots_decimals; SOL = 2, so 1 lot = 0.01 SOL). */
  async baseLotDecimals(market: string): Promise<number> {
    const cached = this.lotDecimals.get(market);
    if (cached !== undefined) return cached;
    const data = await runVulcan<Record<string, unknown>>(["market", "info", market]);
    const dec = Number(data?.base_lots_decimals);
    if (!Number.isInteger(dec) || dec < 0 || dec > 12) throw new Error(`market info ${market}: unexpected base_lots_decimals ${JSON.stringify(data?.base_lots_decimals)}`);
    this.lotDecimals.set(market, dec);
    return dec;
  }

  /**
   * LIMIT_ENTRIES: a resting limit order to open a position.
   * Live: `vulcan trade limit-buy|limit-sell SYMBOL SIZE_IN_BASE_LOTS PRICE`
   * (verified help, 2026-12-19) with --isolated --collateral like market
   * entries. The stop is attached with --sl; Vulcan's guide says not to rely
   * on same-call TP/SL for isolated limit orders, so the bot also checks each
   * cycle that every position has its stop (ensureStops in main). Paper:
   * `paper buy|sell --type limit --price --size --sl --tp` -- paper keeps the
   * TP/SL pending until the order fills.
   * Returns the size actually sent, in tokens (rounded down to whole lots).
   */
  async placeLimitOrder(p: { market: string; side: Side; sizeUsd: number; price: number; stopLossPrice: number; takeProfitPrice?: number }): Promise<{ tokens: number; result: unknown }> {
    const dec = await this.baseLotDecimals(p.market);
    const lots = Math.floor((p.sizeUsd / p.price) * 10 ** dec);
    if (lots < 1) throw new Error(`Limit order too small: $${p.sizeUsd.toFixed(2)} at $${p.price} is under one lot`);
    const tokens = lots / 10 ** dec;
    const price = String(Number(p.price.toPrecision(8))); // vulcan snaps to tick
    const sl = String(Number(p.stopLossPrice.toPrecision(8)));
    const dir = p.side === "bid" ? "buy" : "sell";
    let result: unknown;
    if (this.isLive) {
      const args = ["trade", `limit-${dir}`, p.market, String(lots), price, "--sl", sl, "-y", ...this.walletArgs()];
      if (config.isolatedMargin) args.push("--isolated", "--collateral", marginForNotional(tokens * p.price).toFixed(2));
      result = await runVulcan(args);
    } else {
      const args = ["paper", dir, p.market, "--type", "limit", "--price", price, "--size", String(lots), "--sl", sl];
      if (p.takeProfitPrice !== undefined) args.push("--tp", String(Number(p.takeProfitPrice.toPrecision(8))));
      result = await runVulcan(args);
    }
    logger.info("Placed limit entry order", { ...p, lots, tokens, result });
    return { tokens, result };
  }

  /** Every resting order (entries and take-profit/stop triggers). */
  async listOrders(): Promise<OpenOrder[]> {
    const data = this.isLive ? await runVulcan<unknown>(["trade", "orders", ...this.walletArgs()]) : await runVulcan<unknown>(["paper", "orders"]);
    return parseOrderList(data);
  }

  /**
   * Cancels specific orders by ID. Never cancel-all in live mode: that would
   * also remove the take-profit and stop orders on open positions.
   */
  async cancelOrders(market: string, orderIds: string[]): Promise<void> {
    if (!orderIds.length) return;
    if (this.isLive) await runVulcan(["trade", "cancel", market, ...orderIds, "-y", ...this.walletArgs()]);
    else await runVulcan(["paper", "cancel", market, ...orderIds]);
    logger.info("Cancelled orders", { market, orderIds });
  }

  /** Paper: fill resting paper limit orders against live prices. */
  async paperReconcile(): Promise<void> {
    if (!this.isLive) await runVulcan(["paper", "reconcile"]);
  }

  /** Live: put a stop-loss on an existing position (`trade set-tpsl --sl`). */
  async setStopLoss(market: string, price: number): Promise<void> {
    const sl = String(Number(price.toPrecision(8)));
    const result = await runVulcan(["trade", "set-tpsl", market, "--sl", sl, "-y", ...this.walletArgs()]);
    logger.info("Placed stop-loss on Phoenix", { market, price, result });
  }

  /**
   * Isolated margin accounts that hold collateral but no position -- the
   * margin set aside for a resting limit order (2026-12-30). Kept for the
   * account's value, never treated as positions.
   */
  emptyIsolatedRows: LivePosition[] = [];

  async listOpenPositions(): Promise<LivePosition[]> {
    const data = this.isLive
      ? await runVulcan<unknown>(["position", "list", ...this.walletArgs()])
      : await runVulcan<unknown>(["paper", "positions"]);
    const { open, empty } = splitEmptyPositions(parsePositionList(data));
    this.emptyIsolatedRows = empty;
    return open;
  }
}
