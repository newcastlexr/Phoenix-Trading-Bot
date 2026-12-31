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

### MRC settings optimizer

`node dist/optimize.js` (or `node dist/optimize.js 1h SOL BTC`) replays MRC
on every market with every combination of length (100-300), inner (0.5-1.5)
and outer (1.5-3.5) multipliers, stop (2-8%) and momentum filter -- 1,260
combinations per candle size -- picking on the first 70% of the history and
CHECKING the picks on the last 30% they never saw. It reports your current
settings, the best 5 in the tuning period with their check results, the
"steadiest" combination (best average with its one-step neighbours, least
likely to be luck), and how many of the top 10 stayed profitable in the
check period. The bot runs it once after a deploy (per `OPTIMIZE_RUN_ID` in
`src/autoBacktest.ts`, arguments `OPTIMIZE_ARGS`) and posts it to Discord.
Price source stays `MRC_SOURCE`. `--focus` (e.g. `node dist/optimize.js 1h
--focus`) searches a finer grid (outer 3-5, inner 0.25-0.75, lengths
75-250, stops 4-8%) and then tries the Volatility Stop trend filter on daily
and weekly candles (lengths 10-50, ATR x2/x3) on the 5 best settings,
compared with the same stretch without it, in both periods. Weekly candles
start Monday 00:00 UTC like TradingView's, and the filter is built from
Phoenix daily candles (live and in the backtest).

### Render start command

Use `sh scripts/start.sh`. It keeps the vulcan binary on the persistent disk
(`~/.vulcan/bin/vulcan`), so restarts don't depend on GitHub being up -- the
old `curl ... install.sh | sh && npm start` re-downloaded vulcan on every
start, and when GitHub returned 504 (2026-11-09) the bot started without it
and crashed. It retries the first download 5 times; to upgrade vulcan,
delete `~/.vulcan/bin/vulcan` and restart.

### Backtest

`src/backtest.ts` replays the strategies over real Phoenix candles (market
data only -- no wallet, no orders) and compares normal sizing with MACD
momentum sizing (50-100% of normal size, by how strong the MACD histogram
is in the trade's direction, ranked against its last 200 candles), and
with skipping weak-momentum trades altogether (momentum against the trade,
or weaker than half the last 200 candles). On Render, in the Shell:
```bash
node dist/backtest.js                 # MARKETS, last 2000 candles each (or 1000/500 if Phoenix refuses)
node dist/backtest.js 2000 SOL BTC    # a candle count and/or markets
CANDLE_INTERVAL=4h node dist/backtest.js   # try a setting without changing the bot
```
It uses the service's own settings and the live bot's own signal code
(cross-checked trade-for-trade against the live entry/exit functions):
signals on finished candles fill at the next candle's open; stops are
checked inside each candle, filled at the open on a gap, and assumed to
hit first when a candle touched both a stop and a target; trend
strategies exit and reverse on the opposite signal; divergence takes both
Fib stages (maker fee) and the early exit on an opposite divergence.
MRC enters on a touch of the outer line during the candle after the
lines were drawn (at the line, or the open on a gap), takes profit at the
inner line (maker fee), and on the entry candle itself counts a stop if the
candle reached it and a take-profit only if it closed past the target --
cross-checked trade-for-trade against the live entry rule. Funding isn't
replayed. `BACKTEST_STRATEGIES` (default
`utbot,supertrend,divergence,mrc`) and `BACKTEST_MARGIN_USD` (default 10, the
money each trade uses) adjust the run.

MRC also gets the same trades re-run with 2%, 3%, 4% and 5% stops (plus
your `MRC_STOP_PCT`). `--summary` prints three lines per strategy instead of
the full report.

With `DISCORD_WEBHOOK_URL` set, the bot also runs the backtest once by
itself after a deploy (in separate processes, one after another, so trading
isn't slowed) and posts the results to Discord -- after each deploy and then weekly
(`BACKTEST_WEEKLY=false` stops the weekly run): the full report with each
strategy on its own candle size, then `--summary` runs on the other candle
sizes in 5m / 1h / 4h for comparison. It also runs again whenever a trading setting
changes in Render (strategy, candle sizes, indicator, momentum and trend-filter
settings -- not wallet, keys or webhook), so a settings change shows its result.
Bumping `BACKTEST_RUN_ID` in `src/autoBacktest.ts` forces another run;
`BACKTEST_ON_START=false` turns it off.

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
the bot unattended (never write it into `.env`). **Use only letters and
digits** -- a `$` was silently altered on its way into Render's
environment, so the bot couldn't decrypt the wallet and every trade
failed. The bot now runs `vulcan auth login` at startup and exits loudly
if the password is wrong.
**Import the wallet only after this variable is set:** `vulcan wallet
import` encrypts with `VULCAN_WALLET_PASSWORD` when it's present, without
prompting.
```bash
export VULCAN_WALLET_PASSWORD=...
```

## What's genuinely finished vs. not

**Working, and backed by Vulcan's own documented commands instead of guessed
SDK calls:**
- RSI, Fibonacci retracement levels, and a pivot-based divergence detector (unchanged pure-math logic, still covered by `smoketest.ts`)
- **Entry timing: a market order fires the moment RSI divergence is detected** -- not gated on price having retraced into the 0.382-0.618 Fib zone first. Fibonacci levels are used purely to locate where to take profit (see the two-stage take-profit below), on the premise that price tends to react at those levels (support/resistance-style) regardless of exactly where entry happened, the same way it often reacts at a moving average. The Fib is placed per `FIB_ANCHOR_MODE`. **retest** (default) mirrors ChartPrime's "Fibonacci Sequence Swing" TradingView indicator: the swing runs from the last `FIB_SWING_DEPTH`-candle high (default 150) down to the lowest low since (mirrored for shorts); the 0 is that low, the bottom of the structure; the 1 is whichever of the swing's Fibonacci-sequence levels (steps 0, 1, 2, 3, 5, 8, 13 of 21) the most candles have crossed -- the indicator's thickest line. Those levels sit 38-100% of the swing above the 0, so the range is never a tiny wiggle. **peak**: 0 at the lowest low within `FIB_LOOKBACK_CANDLES`, 1 at the most recent swing high before it. Either way, the targets are the `FIB_TP1` and `FIB_TP2` negative Fib levels beyond the 1 (default -0.618 and -1.618, the owner's choice; previously -0.382 and -1.272). As a backstop, the bot won't enter if either target isn't beyond the entry price.
- **Supertrend strategy** (`STRATEGY=supertrend`, or `both` alongside divergence): trades every Supertrend flip -- long on a flip to green, short on a flip to red -- acting only on finished candles (vulcan returns the forming candle too, and Supertrend can flip and flip back inside a candle; TradingView confirms at the close). The exit is the flip back -- a finished candle closing through the line -- and the opposite trade opens on the next cycle; there's no take-profit. The Phoenix stop order sits `SUPERTREND_STOP_ATR` (default 1) ATR past the line as a safety net: a stop exactly on the line would fire on any wick through it before the candle could close. Each flip is traded once. The indicator (`src/indicators/supertrend.ts`) is a line-for-line port of TradingView's `ta.supertrend` (RMA ATR, `SUPERTREND_ATR_LENGTH` 10, `SUPERTREND_MULTIPLIER` 3), checked value-for-value against a transliteration of the Pine source on 6,000 random candles.
- **UT Bot strategy** (`STRATEGY=utbot`, or in a list like `supertrend,utbot`): "UT Bot Alerts" ported line for line (`src/indicators/utbot.ts`) -- ATR trailing stop at Key Value x ATR, Buy/Sell when the close (or Heikin Ashi close) crosses it -- checked signal-for-signal against a transliteration of the Pine v4 script, Heikin Ashi on and off. Runs as two copies: the BUY copy's Buy opens a long and closes a short, the SELL copy's Sell opens a short and closes a long (`UTBOT_BUY_*` / `UTBOT_SELL_*`, each falling back to `UTBOT_*`). Exits trigger on the other copy's first signal after entry, not its current state, so a slow copy that has sat on "sell" for days doesn't close a fresh long. Finished candles only; safety stop `UTBOT_STOP_ATR` past the trailing line; the bot loads at least the slowest ATR period + 100 candles.
- **Mean Reversion Channel strategy** (`STRATEGY=mrc`, or in a list): "Mean Reversion Channel - MRI Variant" (fareidzulkifli) ported line for line (`src/indicators/mrc.ts`) and checked value-for-value against a separate transliteration of the Pine v4 script -- all 8 filter types, 576,000 values, zero difference. The owner's rules: the moment the live price touches the lower outer (white) line S2, go long; the upper one R2, short. Take profit at the inner line on the same side (S1 / R1) with a single Phoenix take-profit order for the whole position; fixed stop `MRC_STOP_PCT` (default 5%) from entry; no other exit. The lines come from the last finished candle (with 200-candle smoothing they barely move within a candle). One trade per touch: the last finished candle must have closed back inside the line, so after a stop-out with price still past the line the bot waits instead of re-entering every minute. Defaults match the owner's chart (`MRC_SOURCE=hl2`, SuperSmoother, 200, inner 1, outer 2.5 -- the script's own defaults are hlc3 and 2.415). The smoothing needs about twice its length in candles to match TradingView to 0.01%, so the bot loads 2 x `MRC_LENGTH` + 100 and holds until it has 2 x `MRC_LENGTH`.
- **Volatility Stop trend filter** (`VSTOP_FILTER=all` or a list of strategies; off by default): TradingView's Volatility Stop (`src/indicators/vstop.ts`, the ta library's vStop: trailing stop ATR x factor from the highest/lowest close since the last flip) on a higher timeframe -- 3x the chart by default, built from finished Phoenix candles aligned to midnight UTC, or `VSTOP_TIMEFRAME`. A listed strategy may only go long while it's in uptrend and short while it's in downtrend; like the indicator's non-repainting mode, only finished higher-timeframe candles count, so lower-timeframe breaches change nothing. Entries only. Recomputed once per higher-timeframe close (one candle request per market then). Defaults match the owner's chart (close, Length 300, ATR factor 3, x3). Phoenix serves only recent candles while TradingView calculates from years back: with Length 300 the ATR takes thousands of candles to settle, so the bot's trend can differ from the chart's on a few percent of candles (measured: ~4-5% with 400 higher-timeframe candles, ~2% with 700); with a short Length (e.g. 20) they agree exactly after ~50. It needs Length + 10 finished higher-timeframe candles; until then filtered strategies hold on that market and Discord gets one warning. The backtest compares each strategy with and without the filter over the same stretch.
- **Trade dashboard** (owner's request, 2026-12-03): `src/journal.ts` records every trade the bot opens and closes (P&L after estimated fees; exits Phoenix made by itself are put at the stop or take-profit price and marked estimated), account value every 15 minutes and the open positions, in `~/.vulcan/trading-bot-journal-<mode>.json`. With `DASHBOARD_URL` and `DASHBOARD_KEY` set it posts the journal to the Google Apps Script in `scripts/dashboard-apps-script.js` every 5 minutes and after each trade, which saves it to the owner's Drive as `phoenix-bot-journal.json`; the "Phoenix Bot Trades" dashboard in Claude reads that file through the Google Drive connector.
- **VuManChu Cipher B** (`STRATEGY=...,cipher`, owner's choice from the backtest): WaveTrend (9/12/3, hlc3) buy/sell circles -- the waves crossing while oversold (≤ -53) / overbought (≥ 53) -- or, with `CIPHER_ENTRY=divergence`, the divergence dots; enters on a finished `CIPHER_INTERVAL` candle, exits on the next opposite signal of the same kind (which can open the reverse trade), fixed `CIPHER_STOP_PCT`% stop (default 5). Backtest pick: 15m circles with `VSTOP_FILTER=cipher`. Port in `src/indicators/wavetrend.ts`, checked against an independent Python version.
- **Value-area range** (`STRATEGY=...,valuearea`, owner's AAVP idea, 2026-12-09): levels from the previous finished day's volume profile (`VA_PERIOD=week` for last week's; POC + 70% value area, `src/indicators/volumeProfile.ts`). A `VA_INTERVAL` candle (default 1h) that closes back inside the value area after closing below the low line arms a long at the low line; back in from above the high line arms a short at the high line. A close outside cancels it; one trade per re-entry. Enters at market when price reaches the armed line, take-profit at the opposite line, stop `VA_STOP_WIDTH` (default 0.5) x the value area's width past the line. Backtest pick (`src/vaTest.ts`): 1h, daily profile, 0.5, no trend filter.
- **Supertrend pullback** (`STRATEGY=...,stpullback`, owner's Fib idea, 2026-12-10): after a Supertrend flip on a finished `STPB_INTERVAL` candle (default 1h), the swing is measured by stretches of closes above/below the `STPB_SWING_SMA` (default 36; `src/indicators/swings.ts`). Enters when price pulls back to the `STPB_ENTRY` Fib level (0.5) within `STPB_WAIT` candles (24) of the flip; stop at `STPB_STOP` (0.886), take-profit at the -`STPB_TP` extension (-0.618). One trade per flip; a flip that came during an earlier trade on the same market is skipped; always behind the Volatility Stop trend filter. Exits only at its take-profit or stop. Backtest: `src/stFibTest.ts`.
- **Cipher B + EMA pullback** (`STRATEGY=...,cipherema`, owner's strategy, 2026-12-30; `src/indicators/cipherEma.ts`): on a finished `CEMA_INTERVAL` candle (default 4h; `12h` is built from 4h candles, 00:00/12:00 UTC like TradingView). Long when the candle closes above the `CEMA_SLOW` EMA (200), reaches down to the `CEMA_FAST` EMA (50) (low at or below it), Cipher B's money flow (RSI+MFI area) is above zero and the WaveTrend (wt1) is below zero; short mirrored. Enters at the live price, but skips if price has moved more than half the risk from the candle's close. Stop at the swing (lowest low / highest high of the last `CEMA_SWING_LOOKBACK` candles, 10); take-profit `CEMA_RR` (2) x the risk; skips setups whose stop is over `CEMA_MAX_STOP_PCT` (15%) or under `CEMA_MIN_STOP_PCT` (0.3%) away. Exits only at its take-profit or stop. Loads its own longer history (3x the slow EMA) so the 200 EMA matches TradingView. Backtest: `src/cemaTest.ts` (`CEMA_TEST=false` skips the one-off run).
- **Limit entries** (`LIMIT_ENTRIES=true`, 2026-12-19): value area and Supertrend pullback rest a limit order at their line (`vulcan trade limit-buy|limit-sell SYMBOL LOTS PRICE --sl ... --isolated --collateral ...`; paper: `paper buy|sell --type limit` + `paper reconcile`), re-placed when the level moves and cancelled when the setup ends or after 48h. Resting orders are saved in `~/.vulcan/trading-bot-pending-<mode>.json` and count toward position slots and margin. Fills become managed positions. Every cycle (live) the bot also checks each position has a stop-loss order on Phoenix and places one if missing. Tested against a fake exchange (place, re-check, fill, missing stop, cancel, restart, unknown orders). Phoenix lists the isolated margin account behind a resting order as a size-0 "position" with no side; those rows are ignored as positions (they used to make long orders look filled at once, and short ones look like untracked positions -- fixed 2026-12-30) but still count toward account value.
- **Riding the Volatility Stop** (`VSTOP_EXIT=supertrend`, also utbot/forecast; off by default -- owner's rule): the listed trend strategy enters on its own flip only WITH the Volatility Stop's trend, then holds until a finished higher-timeframe candle closes past the line (e.g. 1h Supertrend entries, daily Volatility Stop exits); its own flips no longer close the trade. A fixed `VSTOP_EXIT_STOP_PCT`% stop (default 8) replaces the ATR safety stop, placed natively on Phoenix; `VSTOP_EXIT_TP_PCT` (default 0 = off) adds a take-profit order closing the whole trade that % from entry, after which the next flip with the trend opens a new one. If the Volatility Stop can't be computed, the position stays open on its stop. The backtest shows this for 4/6/8% and your stop, with average hold time, against the strategy's own exits with the filter on entries. `node dist/cipherTest.js [1h,4h] [5]` backtests VuManChu Cipher B (WaveTrend circles or divergence dots in, opposite dot or opposite signal out, with/without the trend filter; posted once per `CIPHER_RUN_ID`). `node dist/vstopSweep.js [1h] [5]` sweeps the Volatility Stop's timeframe (4h-1w), Length (10-50) and ATR factor (2/3) for Supertrend riding the line over one common stretch, split into halves, then tries a take-profit at +5% from entry (all of the position, or half with the rest riding); the bot posts it to Discord once per `SWEEP_RUN_ID`.
- **Harmonic pattern strategy** (`STRATEGY=harmonic`, or in a list): the pattern engine of the XoRonX "HarmonicPatternFinderV3" TradingView indicator, ported line for line (`src/indicators/hpf.ts`) -- its ATR zigzag (checked point-for-point against a separate transliteration of the Pine code), the XABCD search for Bat, Butterfly, Shark, Cypher, Crab, Deep Crab and Gartley, each pattern's PRZ (the overlap of every ratio window, widened by its slack settings), the candle-balance filter, and its sorting/overlap rules. Like the indicator, it analyzes the last 1000 candles (999 finished + a flat stand-in for the live one, the same live and in the backtest). When it shows an *emerging* pattern (X-A-B-C done, D's zone drawn ahead), the bot trades the reversal the moment price reaches the zone's near edge -- long at a bullish one, short at a bearish one, once per pattern, skipped if price is already past the far edge. Exits: stop at the zone's far edge (the script's "PRZ stop", i.e. where the pattern has failed), two Phoenix take-profits at `HARMONIC_TARGET1/2` of the A-to-D move (first stage = the collateral + profit-share rule), and a time limit of `HARMONIC_TIME_LIMIT` pattern lengths stored with the position. The indicator draws no targets, so those follow the owner's reees settings. Backtest trades match the live rule's trade-for-trade.
- **Forecast strategy** (`STRATEGY=forecast`): the math of LuxAlgo's "Adaptive Harmonic Forecast" (`src/indicators/forecast.ts`; CC BY-NC-SA 4.0, non-commercial use only) -- periodogram of the detrended last `FORECAST_LOOKBACK` closes, the `FORECAST_SINES` strongest cycle peaks, a least-squares fit of sin/cos of each plus trend, extended `FORECAST_BARS` ahead -- checked against a numpy version (same cycles and turning points, curves equal to 1e-13). The indicator only redraws on the last bar, so its chart shows today's fit over the past; the bot refits on every finished candle from the closes known then. Rule (the indicator has none): long when the next forecast turning point is a bottom within `FORECAST_ENTRY_WITHIN` candles, short when a top; exit and reverse when a fresh forecast says the opposite; safety stop `FORECAST_STOP_PCT`. Backtest trades match the live rule's.
- **Per-strategy candle sizes** (`DIVERGENCE_INTERVAL`, `SUPERTREND_INTERVAL`, `UTBOT_INTERVAL`, `MRC_INTERVAL`, `HARMONIC_INTERVAL`, `FORECAST_INTERVAL`; unset = `CANDLE_INTERVAL`): each strategy's entries, exits, momentum filter and trend-filter timeframe run on its own candles (`withInterval` in config.ts switches the interval around synchronous strategy code only). The backtest tests each strategy on its own size; the weekly/after-deploy Discord report says so.
- **Momentum filter** (`MOMENTUM_SKIP=mrc`, `all`, or off by default): listed strategies skip entries whose MACD (12/26/9) momentum at the last finished candle is against the trade or, with `MOMENTUM_SKIP_LEVEL=half` (default), weaker than half of the last 200 candles in the trade's direction (`src/momentumFilter.ts`) -- exactly the backtest's "skip" lines, cross-checked trade-for-trade on MRC and Supertrend. The Nov 2-8 backtest (5m) showed it helping MRC (+$14.93 vs +$6.53) and not divergence.
- **Divergence confluence filter**: a divergence only triggers a trade if the *earlier* of its two compared pivots was a genuine RSI extreme -- below `RSI_OVERSOLD_THRESHOLD` (default 30) for a bullish setup, above `RSI_OVERBOUGHT_THRESHOLD` (default 70) for a bearish one. The *later* (confirming) pivot's RSI is checked against the earlier one, not against this threshold -- by definition of divergence it's already moved off the extreme (higher than the earlier low for bullish, lower than the earlier high for bearish), so requiring it to still be past 30/70 would reject exactly the signals this is meant to confirm.
- Position sizing from risk % + stop distance, with concurrency/exposure/leverage caps enforced. The per-market and total exposure caps are measured in **margin (your own money)**, not leveraged position value: at `MAX_LEVERAGE` 3, a 21% per-market cap means $21 of margin on a $100 account, a $63 position. Trades too small to matter (`MIN_TRADE_USD`, default $5) are skipped
- The -90% rolling-24h drawdown circuit breaker (flattens positions, halts new entries, requires manual `reset()`)
- Order placement sized in USD notional (no lot/tick conversion -- vulcan resolves that internally), with native on-chain stop-loss in live mode via `vulcan trade market-buy/sell --sl`
- **Two-stage take-profit, placed as real orders on Phoenix in live mode**: at the near Fib target (`FIB_TP1`, default -0.618, the "pink" level), sell enough to recover the real collateral committed plus `PROFIT_SHARE_AT_PARTIAL_PCT` (default 50%) of the profit earned by then; the rest exits at the farther target (`FIB_TP2`, default -1.618, "orange"). Right after entry the bot reads the real filled size from `vulcan position list` and places both stages with `vulcan trade set-tpsl SYMBOL --tp-level PRICE:TOKENS --tp-level PRICE:TOKENS` (sizing in `src/takeProfitPlan.ts`), so Phoenix runs the exits even if the bot is down; the bot just notices fills during reconciliation and posts them to Discord. Positions that predate this, or whose placement failed, get their orders placed on the next cycle. **Why not a bot-managed partial sell:** a plain `--reduce-only` market sell doesn't reach an isolated position -- live, it went to the main (cross) account and opened a SHORT instead of reducing the long (NEAR, 2026-10-20). `set-tpsl` and `position close` were both dry-run against a real isolated position first and target it correctly. Paper mode still manages the two stages in the bot loop.
- Isolated margin (`ISOLATED_MARGIN=true`, default on) in live mode: every order adds `--isolated --collateral <notional/MAX_LEVERAGE>`, verified against real `vulcan trade market-buy/sell --help` output. This also makes `MAX_LEVERAGE` an actually-enforced cap instead of a bot-side-only sanity check, and is what the partial take-profit's "real collateral committed" figure is based on. **Paper mode can't simulate the isolated/collateral flags** -- `vulcan paper buy --help` has no such flags, confirmed from real output -- but the partial-take-profit math still runs the same way in paper mode, computed the same way the live collateral would be.
- Trader registration via `vulcan account register` / `vulcan account info`
- Candle and price data via `vulcan market candles` / `vulcan market ticker` -- verified symbol format (bare tickers, e.g. `SOL`, no `-PERP` suffix) and verified timeframe strings (`1m`/`5m`/`15m`/`1h`/`4h`/`1d`)
- Funding-rate-aware early exit (`vulcan market ticker`'s `funding_rate` field), which was a stubbed TODO in the original Rise-SDK version
- Each cycle reconciles in-memory position state against `vulcan position list` (live) / `vulcan paper positions` (paper), so a native on-chain TP/SL fill no longer leaves this process pointing at a stale position
- **Optional Discord notifications** (`DISCORD_WEBHOOK_URL`): when set, posts a message on every entry, partial/final take-profit, bot-initiated close, and circuit-breaker trip -- plus one case nothing else announces: a position closing on its own between cycles, which in live mode almost always means the native on-chain stop-loss fired. Leave unset to run silently; a bad or unreachable webhook is swallowed and logged, never thrown into the trading loop.
- **Never stacks into a market that's already open.** Before any entry, the bot checks Phoenix's own position list, not just its memory. vulcan reports isolated positions as `SYMBOL [iso]`; matching that against the bare ticker is what once made the bot forget a live NBIS position every cycle and buy it three times. A position the bot isn't tracking gets one Discord warning and is left alone (no adding, no bot-managed take-profit; its on-chain stop-loss still applies).
- **Open positions survive a restart.** `~/.vulcan/trading-bot-positions-<paper|live>.json` (one file per mode, so paper and live positions never mix; override with `POSITIONS_STATE_FILE`) is written after every cycle and reloaded on startup. It lives beside vulcan's data because that folder is a persistent disk on Render; the project folder is wiped on every deploy, so the old project-root file never actually survived a restart there. This persistence was first added -- found necessary during paper testing, where two restarts a couple minutes apart both caught the same live divergence signal and both bought in, because the second restart had no memory that the first one had already opened a position. Each restart now resumes from exactly what it had open before, and reconciliation still prunes/syncs it against vulcan's own authoritative state every cycle on top of that.

**Needs your own verification before it's real:**
- **Exact JSON field names**: `src/execution/vulcanClient.ts` parses vulcan's `-o json` output defensively (tries a couple of likely field names per response), but was written against the documented command reference, not a line-by-line diff of real output for every command. Run the bot in paper mode and watch the logs for "Unexpected ... shape" errors, which point at exactly which field name needs adjusting.
- **X/Twitter sentiment**: stubbed out in `src/sentiment/xSentiment.ts`, always returns `"unavailable"`, not wired into any trading decision. Add a real data source and wire it into `strategy.ts` if you want it to matter.
- **Divergence detection** (`src/indicators/divergence.ts`) is a working baseline (pivot lookback + RSI comparison), not a tuned signal. Expect to iterate on pivot spacing, minimum RSI delta, and false-positive rate against real data before trusting it with size.
- **Paper-mode stop-loss** is monitored by this bot's own loop (checking price against the stored stop each cycle), not a native bracket order. Live mode's stop-loss is a real on-chain bracket, so that exit doesn't depend on this process staying alive; paper mode's exit is only as fast as `LOOP_INTERVAL_MS`.
- **If take-profit orders can't be placed on Phoenix** (two failures in a row triggers a Discord alert), the bot falls back to closing the WHOLE position itself with `vulcan position close` when the first target is hit -- that fallback only runs while the bot is up. The stop-loss is always a Phoenix order.

## Project layout

```
src/
  config.ts              env vars, risk limits, paper/live mode switch
  types.ts
  indicators/
    rsi.ts                Wilder's RSI
    fibonacci.ts           retracement level calc + zone checks
    divergence.ts           pivot detection, divergence, Fib anchors
    supertrend.ts / utbot.ts / mrc.ts / macd.ts / vstop.ts   the other indicators
  vstopFilter.ts            Volatility Stop trend filter (live + backtest)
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
  backtest.ts               replays strategies over real candles (backtestEngine.ts; MACD in indicators/macd.ts)
```

## Open items worth deciding before a serious live run

- **No process supervision** is set up. Wrap this with something that restarts on crash (pm2, systemd, a Render background worker) if it's going to run unattended for real.
- **Price source for new-entry decisions** is last-candle close, not live orderbook bid/ask. For entries that's a reasonable approximation; for anything latency-sensitive, call `vulcan market orderbook` instead.
- Consider whether some of this bot's custom logic (divergence + Fib zones) is worth eventually expressing as rules Vulcan's own `strategy ta start` runner could execute directly -- it would get you ledger-backed pause/resume/finalize and detached background runs for free. As of this Vulcan version, that runner only supports single-indicator threshold/cross conditions, not multi-bar divergence or derived Fibonacci levels, so this bot's own loop is still doing the part Vulcan can't.

## Strategy allowances (2026-12-31)

The bot manages how much each strategy may trade with, from that strategy's own closed trades in the journal (`src/risk/allowance.ts`, state in `~/.vulcan/trading-bot-allowance-<mode>.json`):

- **Warning and docked** when a strategy's losses since its best point reach `ALLOW_WARN_PCT` (10) of the account: it trades at `ALLOW_DOCK_MULT` (0.5) of normal size. It gets the full allowance back if it recovers to within `ALLOW_RECOVER_PCT` (5) of its best.
- **Cut off and flagged for review** at `ALLOW_CUT_PCT` (20): no new trades for it (open ones finish normally). Turn it back on with `STRATEGY_RESUME` = text containing its name, e.g. `valuearea 12/31/2026`; it acts once per new value and the strategy starts a clean slate.
- **Boost** (only with `ALLOW_BOOST=true`): last `ALLOW_BOOST_TRADES` (20) trades made `ALLOW_BOOST_PCT` (10) of the account gives `ALLOW_BOOST_MULT` (1.5x), `ALLOW_BOOST2_PCT` (20) gives `ALLOW_BOOST2_MULT` (2x); needs `ALLOW_BOOST_MIN_TRADES` (10). Stays on until results fall below half the threshold. Boosted strategies are checked first on each market and other strategies leave `PRIORITY_RESERVE_PCT` (25) of the account free for them. Off by default: on the Dec 1-30 trades every boost setting did worse.
- Size = `MAX_RISK_PER_TRADE_PCT` and `MAX_SINGLE_ASSET_EXPOSURE_PCT` times the multiplier. Changes and a summary at each start go to Discord. `ALLOWANCES=false` turns it all off.
- Replay on the Dec 1-30 journal (each trade scaled to the size it would have had): 10%/20% without boost +$25 vs -$56 actual; Cipher cut Dec 8, Supertrend Dec 18; value area docked Dec 18 to 22, never cut.
