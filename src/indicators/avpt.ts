// Anchored VWAP Pullback & Target Zones [PhenLabs] -- port of the Pine v6
// script (owner's request, 2026-12-04). Closed candles only, matching the
// script's barstate.isconfirmed state machine:
//   1. A confirmed swing low/high (swingLen bars each side) anchors a VWAP
//      rebuilt from the pivot bar; the move must stretch minImpulseAtr x ATR
//      before pullbacks count ("armed").
//   2. Price pulls back into the value band (AVWAP +/- bandSigma x sigma).
//   3. A reclaim candle (close back past the AVWAP, body in the trade's
//      direction, closing near the prior bar's extreme) is a signal if the
//      profile's trend-efficiency, quality, activity and depth checks pass.
//   4. Trade plan: stop beyond the pullback (clamped to minRiskAtr..3 ATR),
//      TP1/TP2/TP3 at 1R/2R/3R, TP2 or TP3 snapped to the impulse extreme
//      ("magnet") when it sits 1.3-2.4R or 2.4-4.5R away.
// Each profile also tracks its open plan the way the script does (stop,
// breakeven after TP1, TP3, 60-bar expiry), because a profile with an open
// plan in one direction ignores new signals in that direction.
import type { Candle } from "../types.js";

export interface AvptProfile {
  name: string;
  bandSigma: number;
  outerSigma: number;
  minErPct: number;
  minQual: number;
  slScale: number;
  minRiskAtr: number;
  minRelAct: number;
}

// The script's built-in profiles, in its order (Custom left out).
export const AVPT_PROFILES: AvptProfile[] = [
  { name: "Balanced", bandSigma: 1.0, outerSigma: 2.0, minErPct: 26, minQual: 52, slScale: 1.0, minRiskAtr: 0.35, minRelAct: 0 },
  { name: "Conservative", bandSigma: 0.8, outerSigma: 1.75, minErPct: 35, minQual: 60, slScale: 1.15, minRiskAtr: 0.35, minRelAct: 0 },
  { name: "Aggressive", bandSigma: 1.25, outerSigma: 2.3, minErPct: 18, minQual: 44, slScale: 0.85, minRiskAtr: 0.3, minRelAct: 0 },
  { name: "Shallow Pullback", bandSigma: 0.65, outerSigma: 1.6, minErPct: 30, minQual: 55, slScale: 0.9, minRiskAtr: 0.3, minRelAct: 0 },
  { name: "Deep Value Reclaim", bandSigma: 1.45, outerSigma: 2.5, minErPct: 22, minQual: 48, slScale: 1.25, minRiskAtr: 0.4, minRelAct: 0 },
  { name: "Volume Climax", bandSigma: 1.0, outerSigma: 2.0, minErPct: 24, minQual: 58, slScale: 0.95, minRiskAtr: 0.32, minRelAct: 1.25 },
];

export interface AvptSettings {
  swingLen: number;
  maxPbPerAnchor: number;
  minImpulseAtr: number;
  slBufferAtr: number;
  magnet: boolean; // "R Ladder + Impulse High/Low Magnet" (the script's default)
  breakeven: boolean;
}

export const AVPT_DEFAULTS: AvptSettings = { swingLen: 10, maxPbPerAnchor: 2, minImpulseAtr: 1.4, slBufferAtr: 0.2, magnet: true, breakeven: true };

export interface AvptSignal {
  i: number; // index of the signal (closed) candle
  dir: 1 | -1;
  entry: number; // the signal candle's close
  stop: number;
  tp1: number;
  tp2: number;
  tp3: number;
  quality: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

function sma(xs: number[], n: number): Array<number | null> {
  const out: Array<number | null> = new Array(xs.length).fill(null);
  let s = 0;
  for (let i = 0; i < xs.length; i++) {
    s += xs[i];
    if (i >= n) s -= xs[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}

// Pine ta.atr: RMA of true range, seeded with the SMA of the first n.
function atr(c: Candle[], n: number): Array<number | null> {
  const out: Array<number | null> = new Array(c.length).fill(null);
  let prev: number | null = null;
  let seed = 0;
  for (let i = 0; i < c.length; i++) {
    const tr = i === 0 ? c[i].high - c[i].low : Math.max(c[i].high - c[i].low, Math.abs(c[i].high - c[i - 1].close), Math.abs(c[i].low - c[i - 1].close));
    if (i < n) {
      seed += tr;
      if (i === n - 1) prev = seed / n;
    } else prev = (prev! * (n - 1) + tr) / n;
    out[i] = prev;
  }
  return out;
}

// Pine ta.pivothigh/pivotlow(src, len, len): the value at bar i-len when it is
// the extreme of the window -- strictly beyond the bars on its left, at least
// equal to those on its right.
function pivot(xs: number[], i: number, len: number, high: boolean): number | null {
  const p = i - len;
  if (p - len < 0) return null;
  const v = xs[p];
  for (let k = p - len; k < p; k++) if (high ? xs[k] >= v : xs[k] <= v) return null;
  for (let k = p + 1; k <= i; k++) if (high ? xs[k] > v : xs[k] < v) return null;
  return v;
}

interface Plan {
  dir: 1 | -1;
  entryBar: number;
  entry: number;
  activeSl: number;
  tp1: number;
  tp3: number;
  tp1Hit: boolean;
  open: boolean;
}

interface Engine {
  p: AvptProfile;
  bullInZone: boolean;
  bullPbLow: number | null;
  bullPbUsed: number;
  bearInZone: boolean;
  bearPbHigh: number | null;
  bearPbUsed: number;
  plan: Plan | null;
}

/** Signals for each profile (same order as `profiles`). */
export function computeAvpt(c: Candle[], profiles: AvptProfile[] = AVPT_PROFILES, s: AvptSettings = AVPT_DEFAULTS): AvptSignal[][] {
  const n = c.length;
  const highs = c.map((x) => x.high);
  const lows = c.map((x) => x.low);
  const atr14 = atr(c, 14);
  const volSma = sma(c.map((x) => x.volume), 20);
  const absChg = c.map((x, i) => (i === 0 ? 0 : Math.abs(x.close - c[i - 1].close)));
  const chgSma = sma(absChg, 10);
  const out: AvptSignal[][] = profiles.map(() => []);
  const engines: Engine[] = profiles.map((p) => ({ p, bullInZone: false, bullPbLow: null, bullPbUsed: 0, bearInZone: false, bearPbHigh: null, bearPbUsed: 0, plan: null }));

  let bullActive = false, bullAnchorPrice = NaN, bullSumWP = 0, bullSumWP2 = 0, bullSumW = 0, bullAvwap = NaN, bullStd = 0, bullImpHigh = NaN, bullArmed = false;
  let bearActive = false, bearAnchorPrice = NaN, bearSumWP = 0, bearSumWP2 = 0, bearSumW = 0, bearAvwap = NaN, bearStd = 0, bearImpLow = NaN, bearArmed = false;

  for (let i = 0; i < n; i++) {
    const { open, high, low, close, volume } = c[i];
    const tick = Math.max(close * 1e-7, 1e-12);
    const safeAtr = atr14[i] ?? Math.max(high - low, tick * 10);
    const barSpan = Math.max(high - low, tick);
    const vs = volSma[i];
    const hasRealVol = volume > 0 && vs !== null && vs > 0;
    const relActivity = hasRealVol ? volume / vs! : barSpan / Math.max(safeAtr, tick);
    const actNorm = clamp(relActivity / 2, 0, 1);
    const barWeight = hasRealVol ? Math.max(volume, 1e-6) : Math.max(relActivity, 0.1);
    const netMove = i >= 10 ? Math.abs(close - c[i - 10].close) : 0;
    const pathMove = (chgSma[i] ?? 0) * 10;
    const erPct = pathMove > 0 ? clamp((netMove / pathMove) * 100, 0, 100) : 0;
    const erNorm = clamp(erPct / 55, 0, 1);
    const bullClose = clamp((close - low) / barSpan, 0, 1);
    const bearClose = clamp((high - close) / barSpan, 0, 1);
    const round1 = (x: number) => Math.round(x * 10) / 10;
    const bullQual = round1(clamp((0.4 * bullClose + 0.35 * erNorm + 0.25 * actNorm) * 100 * (close > open ? 1 : 0.85), 0, 100));
    const bearQual = round1(clamp((0.4 * bearClose + 0.35 * erNorm + 0.25 * actNorm) * 100 * (close < open ? 1 : 0.85), 0, 100));
    const prevHigh = i > 0 ? c[i - 1].high : high;
    const prevLow = i > 0 ? c[i - 1].low : low;
    const fiveBarMoveAtr = (close - (i >= 5 ? c[i - 5].close : close)) / Math.max(safeAtr, tick);
    const bearCrashGuard = fiveBarMoveAtr < -3.6 && close < open;
    const bullCrashGuard = fiveBarMoveAtr > 3.6 && close > open;
    const hlc3 = (high + low + close) / 3;

    // A: resolve each profile's open plan.
    for (const e of engines) {
      const cp = e.plan;
      if (!cp || !cp.open || i <= cp.entryBar) continue;
      const stopHit = cp.dir === 1 ? low <= cp.activeSl : high >= cp.activeSl;
      if (stopHit) cp.open = false;
      else {
        if (!cp.tp1Hit && (cp.dir === 1 ? high >= cp.tp1 : low <= cp.tp1)) {
          cp.tp1Hit = true;
          if (s.breakeven) cp.activeSl = cp.entry;
        }
        if (cp.dir === 1 ? high >= cp.tp3 : low <= cp.tp3) cp.open = false;
        else if (i - cp.entryBar >= 60) cp.open = false;
      }
    }

    // B: extend the live anchored VWAPs.
    if (bullActive) {
      bullSumWP += barWeight * hlc3;
      bullSumWP2 += barWeight * hlc3 * hlc3;
      bullSumW += barWeight;
      bullAvwap = bullSumWP / Math.max(bullSumW, 1e-9);
      bullStd = Math.max(Math.sqrt(Math.max(0, bullSumWP2 / Math.max(bullSumW, 1e-9) - bullAvwap * bullAvwap)), safeAtr * 0.25);
      if (Number.isNaN(bullImpHigh) || high >= bullImpHigh) bullImpHigh = high;
      if (!bullArmed && bullImpHigh - bullAnchorPrice >= s.minImpulseAtr * safeAtr) bullArmed = true;
      if (close < bullAnchorPrice || close < bullAvwap - 2.6 * bullStd) {
        bullActive = false;
        bullArmed = false;
        for (const e of engines) e.bullInZone = false;
      }
    }
    if (bearActive) {
      bearSumWP += barWeight * hlc3;
      bearSumWP2 += barWeight * hlc3 * hlc3;
      bearSumW += barWeight;
      bearAvwap = bearSumWP / Math.max(bearSumW, 1e-9);
      bearStd = Math.max(Math.sqrt(Math.max(0, bearSumWP2 / Math.max(bearSumW, 1e-9) - bearAvwap * bearAvwap)), safeAtr * 0.25);
      if (Number.isNaN(bearImpLow) || low <= bearImpLow) bearImpLow = low;
      if (!bearArmed && bearAnchorPrice - bearImpLow >= s.minImpulseAtr * safeAtr) bearArmed = true;
      if (close > bearAnchorPrice || close > bearAvwap + 2.6 * bearStd) {
        bearActive = false;
        bearArmed = false;
        for (const e of engines) e.bearInZone = false;
      }
    }

    // C: new swing anchors, VWAP rebuilt from the pivot bar.
    const L = s.swingLen;
    const seed = (bull: boolean) => {
      let sWP = 0, sWP2 = 0, sW = 0;
      let ext = bull ? high : low;
      for (let k = L; k >= 0; k--) {
        const b = c[i - k];
        const spanK = Math.max(b.high - b.low, tick);
        const wk = hasRealVol ? Math.max(b.volume, 1e-6) : Math.max(spanK / Math.max(safeAtr, tick), 0.1);
        const pk = (b.high + b.low + b.close) / 3;
        sWP += wk * pk;
        sWP2 += wk * pk * pk;
        sW += wk;
        if (bull ? b.high >= ext : b.low <= ext) ext = bull ? b.high : b.low;
      }
      const avwap = sWP / Math.max(sW, 1e-9);
      const std = Math.max(Math.sqrt(Math.max(0, sWP2 / Math.max(sW, 1e-9) - avwap * avwap)), safeAtr * 0.25);
      return { sWP, sWP2, sW, avwap, std, ext };
    };
    const pl = pivot(lows, i, L, false);
    const ph = pivot(highs, i, L, true);
    const ref = engines[0];
    if (pl !== null) {
      const replace = !bullActive || pl < bullAnchorPrice || ref.bullPbUsed >= s.maxPbPerAnchor || (bullArmed && pl > bullAnchorPrice && high - pl >= s.minImpulseAtr * safeAtr);
      if (replace && close > pl) {
        const r = seed(true);
        bullActive = true;
        bullAnchorPrice = pl;
        bullSumWP = r.sWP;
        bullSumWP2 = r.sWP2;
        bullSumW = r.sW;
        bullAvwap = r.avwap;
        bullStd = r.std;
        bullImpHigh = r.ext;
        bullArmed = r.ext - pl >= s.minImpulseAtr * safeAtr;
        for (const e of engines) {
          e.bullInZone = false;
          e.bullPbLow = null;
          e.bullPbUsed = 0;
        }
      }
    }
    if (ph !== null) {
      const replace = !bearActive || ph > bearAnchorPrice || ref.bearPbUsed >= s.maxPbPerAnchor || (bearArmed && ph < bearAnchorPrice && ph - low >= s.minImpulseAtr * safeAtr);
      if (replace && close < ph) {
        const r = seed(false);
        bearActive = true;
        bearAnchorPrice = ph;
        bearSumWP = r.sWP;
        bearSumWP2 = r.sWP2;
        bearSumW = r.sW;
        bearAvwap = r.avwap;
        bearStd = r.std;
        bearImpLow = r.ext;
        bearArmed = ph - r.ext >= s.minImpulseAtr * safeAtr;
        for (const e of engines) {
          e.bearInZone = false;
          e.bearPbHigh = null;
          e.bearPbUsed = 0;
        }
      }
    }

    // D: pullback arming and reclaim, per profile.
    engines.forEach((e, ei) => {
      const p = e.p;
      const openDir = e.plan && e.plan.open ? e.plan.dir : 0;
      let take: 1 | -1 | 0 = 0;
      if (bullActive && bullArmed && e.bullPbUsed < s.maxPbPerAnchor && !Number.isNaN(bullAvwap)) {
        const upper = bullAvwap + p.bandSigma * bullStd;
        const lowerDef = bullAvwap - p.outerSigma * bullStd;
        if (low <= upper && close >= lowerDef && close > bullAnchorPrice && high < bullImpHigh) {
          if (!e.bullInZone) {
            e.bullInZone = true;
            e.bullPbLow = low;
          } else if (low < (e.bullPbLow ?? low)) e.bullPbLow = low;
        } else if (close < lowerDef) e.bullInZone = false;
        const reclaim = e.bullInZone && close > bullAvwap && close > open && close >= prevHigh - 0.2 * safeAtr;
        if (reclaim && openDir !== 1) {
          const impLeg = Math.max(bullImpHigh - bullAnchorPrice, safeAtr * 0.5);
          const depth = (bullImpHigh - (e.bullPbLow ?? low)) / impLeg;
          if (erPct >= p.minErPct && bullQual >= p.minQual && relActivity >= p.minRelAct && depth >= 0.12 && depth <= 0.85 && !bearCrashGuard) take = 1;
          else e.bullInZone = false;
        }
      }
      if (bearActive && bearArmed && e.bearPbUsed < s.maxPbPerAnchor && !Number.isNaN(bearAvwap) && take !== 1) {
        const lower = bearAvwap - p.bandSigma * bearStd;
        const upperDef = bearAvwap + p.outerSigma * bearStd;
        if (high >= lower && close <= upperDef && close < bearAnchorPrice && low > bearImpLow) {
          if (!e.bearInZone) {
            e.bearInZone = true;
            e.bearPbHigh = high;
          } else if (high > (e.bearPbHigh ?? high)) e.bearPbHigh = high;
        } else if (close > upperDef) e.bearInZone = false;
        const reclaim = e.bearInZone && close < bearAvwap && close < open && close <= prevLow + 0.2 * safeAtr;
        if (reclaim && openDir !== -1) {
          const impLeg = Math.max(bearAnchorPrice - bearImpLow, safeAtr * 0.5);
          const depth = ((e.bearPbHigh ?? high) - bearImpLow) / impLeg;
          if (erPct >= p.minErPct && bearQual >= p.minQual && relActivity >= p.minRelAct && depth >= 0.12 && depth <= 0.85 && !bullCrashGuard) take = -1;
          else e.bearInZone = false;
        }
      }
      if (!take) return;
      if (e.plan) e.plan.open = false; // a new signal replaces any open plan
      const eff = s.slBufferAtr * p.slScale;
      const rawSl =
        take === 1
          ? Math.min(e.bullPbLow ?? low, bullAvwap - p.bandSigma * bullStd) - eff * safeAtr
          : Math.max(e.bearPbHigh ?? high, bearAvwap + p.bandSigma * bearStd) + eff * safeAtr;
      const risk = clamp(Math.abs(close - rawSl), safeAtr * p.minRiskAtr, safeAtr * 3);
      const stop = close - take * risk;
      const tp1 = close + take * risk;
      let tp2 = close + take * 2 * risk;
      let tp3 = close + take * 3 * risk;
      if (s.magnet) {
        const ext = take === 1 ? bullImpHigh : bearImpLow;
        if (!Number.isNaN(ext)) {
          const distR = (take * (ext - close)) / risk;
          if (distR >= 1.3 && distR <= 2.4) tp2 = ext;
          else if (distR > 2.4 && distR <= 4.5) tp3 = ext;
        }
      }
      out[ei].push({ i, dir: take, entry: close, stop, tp1, tp2, tp3, quality: take === 1 ? bullQual : bearQual });
      e.plan = { dir: take, entryBar: i, entry: close, activeSl: stop, tp1, tp3, tp1Hit: false, open: true };
      if (take === 1) {
        e.bullInZone = false;
        e.bullPbUsed += 1;
      } else {
        e.bearInZone = false;
        e.bearPbUsed += 1;
      }
    });
  }
  return out;
}
