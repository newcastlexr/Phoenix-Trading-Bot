# Phoenix Perpetuals Trading Bot

RSI/Fibonacci divergence trading bot for **Phoenix Perpetuals** (phoenix.trade)
on Solana -- leveraged perps, isolated margin, native on-chain stop-loss/
take-profit.

This bot runs on top of **Vulcan** (`Ellipsis-Labs/vulcan-cli`), Phoenix's own
official agent-facing CLI, rather than talking to the Solana RPC or Phoenix
API directly. Everything that was previously hand-rolled against the Rise
SDK -- trader registration, order/stop-loss formatting, candle fetching,
market symbol spelling -- is now a documented `vulcan` subcommand instead of
guessed wire-level behavior. The only genuinely custom part of this codebase
is the strategy itself: RSI divergence + Fibonacci retracement-zone entry
timing, which Vulcan's own built-in strategy runner doesn't support natively
(it only does single-indicator threshold/cross rules).

## Before you touch real money

1. **Run in paper mode first.** `TRADING_MODE=paper` (the default) uses live
   Phoenix prices with zero wallet activity and zero funds at risk --
   Vulcan's own paper-trading engine, not a guess on our part. Watch it run
   through at least one full market cycle before considering live mode.
2. **Fund a dedicated wallet with only what you'd accept losing entirely**,
   when you do go live. The risk limits (25% equity/trade, 3 concurrent
   positions, 5x leverage cap, -90% drawdown halt) are intentionally
   aggressive by your own choice, not defaults either of us picked lightly.

## Setup

```bash
# 1. Install Vulcan (one-time, on whatever machine will run the bot)
curl -fsSL https://github.com/Ellipsis-Labs/vulcan-cli/releases/latest/download/install.sh | sh
vulcan version

# 2. Install this bot's dependencies
npm install
cp .env.example .env
# Defaults to TRADING_MODE=paper -- no further setup needed to try it.

# 3. Run
npm run dev     # tsx watch, for iterating
npm run build && npm start   # production run
```

`src/smoketest.ts` exercises the RSI/Fibonacci/risk/circuit-breaker logic
with synthetic data and touches neither the network nor vulcan:
```bash
npx tsx src/smoketest.ts
```

## Going live (after paper mode has proven out)

```bash
vulcan wallet create --name trading-bot   # prompts for a password -- keep it private
# fund the printed address with SOL (tx fees) and USDC (collateral)
vulcan account register -w trading-bot    # one-time trader registration
vulcan margin status -w trading-bot -o json   # confirm collateral landed
```

Then in `.env`:
```
TRADING_MODE=live
VULCAN_WALLET_NAME=trading-bot
```

And export the wallet password in whatever shell/service environment runs
the bot unattended (never write it into `.env`):
```bash
export VULCAN_WALLET_PASSWORD=...
```

## What's genuinely finished vs. not

**Working, and backed by Vulcan's own documented commands instead of guessed
SDK calls:**
- RSI, Fibonacci retracement levels, and a pivot-based divergence detector (unchanged pure-math logic, still covered by `smoketest.ts`)
- Position sizing from risk % + stop distance, with concurrency/exposure/leverage caps enforced
- The -90% rolling-24h drawdown circuit breaker (flattens positions, halts new entries, requires manual `reset()`)
- Order placement sized in USD notional (no lot/tick conversion -- vulcan resolves that internally), with native on-chain stop-loss/take-profit in live mode via `vulcan trade market-buy/sell --tp --sl`
- Trader registration via `vulcan account register` / `vulcan account info`
- Candle and price data via `vulcan market candles` / `vulcan market ticker` -- verified symbol format (bare tickers, e.g. `SOL`, no `-PERP` suffix) and verified timeframe strings (`1m`/`5m`/`15m`/`1h`/`4h`/`1d`)
- Funding-rate-aware early exit (`vulcan market ticker`'s `funding_rate` field), which was a stubbed TODO in the original Rise-SDK version
- Each cycle reconciles in-memory position state against `vulcan position list` (live) / `vulcan paper positions` (paper), so a native on-chain TP/SL fill no longer leaves this process pointing at a stale position

**Needs your own verification before it's real:**
- **Exact JSON field names**: `src/execution/vulcanClient.ts` parses vulcan's `-o json` output defensively (tries a couple of likely field names per response), but was written against the documented command reference, not a line-by-line diff of real output for every command. Run the bot in paper mode and watch the logs for "Unexpected ... shape" errors, which point at exactly which field name needs adjusting.
- **X/Twitter sentiment**: stubbed out in `src/sentiment/xSentiment.ts`, always returns `"unavailable"`, not wired into any trading decision. Add a real data source and wire it into `strategy.ts` if you want it to matter.
- **Divergence detection** (`src/indicators/divergence.ts`) is a working baseline (pivot lookback + RSI comparison), not a tuned signal. Expect to iterate on pivot spacing, minimum RSI delta, and false-positive rate against real data before trusting it with size.
- **Paper-mode TP/SL** is monitored by this bot's own loop (checking price against the stored stop/target each cycle), not a native bracket order -- `vulcan paper` doesn't support `--tp`/`--sl` (documented v1 limitation). Live mode uses real on-chain brackets, so exits there don't depend on this process staying alive; paper mode's "exit" is only as fast as `LOOP_INTERVAL_MS`.

## Project layout

```
src/
  config.ts              env vars, risk limits, paper/live mode switch
  types.ts
  indicators/
    rsi.ts                Wilder's RSI
    fibonacci.ts           retracement level calc + zone checks
    divergence.ts           pivot detection, divergence, Fib anchors
  risk/
    riskManager.ts         position sizing, exposure + leverage caps
    circuitBreaker.ts       rolling drawdown halt
  execution/
    vulcanClient.ts         wraps the `vulcan` CLI: candles, price, orders w/ TP/SL, registration, equity, position list
  sentiment/xSentiment.ts   stub, disabled by default
  strategy.ts               ties indicators (+ funding rate) into enter/exit decisions
  logger.ts                structured decision logging (console + trading-bot.log)
  main.ts                   the loop: reconcile positions, check circuit breaker, re-evaluate opens, look for new entries
  smoketest.ts              offline sanity check, no network/vulcan
```

## Open items worth deciding before a serious live run

- **No process supervision** is set up. Wrap this with something that restarts on crash (pm2, systemd, a Render background worker) if it's going to run unattended for real.
- **Price source for new-entry decisions** is last-candle close, not live orderbook bid/ask. For entries that's a reasonable approximation; for anything latency-sensitive, call `vulcan market orderbook` instead.
- Consider whether some of this bot's custom logic (divergence + Fib zones) is worth eventually expressing as rules Vulcan's own `strategy ta start` runner could execute directly -- it would get you ledger-backed pause/resume/finalize and detached background runs for free. As of this Vulcan version, that runner only supports single-indicator threshold/cross conditions, not multi-bar divergence or derived Fibonacci levels, so this bot's own loop is still doing the part Vulcan can't.
