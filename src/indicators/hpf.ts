import type { Candle } from "../types.js";

/**
 * "HarmonicPatternFinderV3 - [XoRonX]" (TradingView, Pine v6), the
 * pattern engine ported line for line: its ATR zigzag, pivot events,
 * the XABCD search with each pattern's PRZ (the zone D must land in:
 * the overlap of every ratio window, widened by the slack settings), the
 * candle-balance filter, and the sorting/overlap rules that decide which
 * patterns it shows. Drawing code is left out.
 *
 * Outputs, as on the chart:
 *   confirmed  -- finished patterns (D inside the PRZ, D no longer the live swing)
 *   transient  -- D inside the PRZ and still the live swing
 *   projections / oneAhead -- X-A-B-C found, D not in the PRZ yet ("emerging")
 *   overshot   -- D went past the PRZ (failed)
 * nearD = the PRZ edge price reaches first; farD = the far edge (the
 * script's "PRZ stop").
 */
export const HPF_PATTERNS = ["Bat", "Butterfly", "Shark", "Cypher", "Crab", "Deep Crab", "Gartley"] as const;

interface PatternDesc {
  ab2xaMin: number; ab2xaMax: number; bc2abMin: number; bc2abMax: number; cd2bcMin: number; cd2bcMax: number;
  ad2xaMin: number; ad2xaMax: number; cd2xcMin: number; cd2xcMax: number; xc2xaMin: number; xc2xaMax: number;
  cd2abMin: number; cd2abMax: number; bc2xaMin: number; bc2xaMax: number; cd2adMin: number; cd2adMax: number;
  name: string; id: number;
}
const def = (v: number[], name: string, id: number): PatternDesc => ({
  ab2xaMin: v[0], ab2xaMax: v[1], bc2abMin: v[2], bc2abMax: v[3], cd2bcMin: v[4], cd2bcMax: v[5], ad2xaMin: v[6], ad2xaMax: v[7],
  cd2xcMin: v[8], cd2xcMax: v[9], xc2xaMin: v[10], xc2xaMax: v[11], cd2abMin: v[12], cd2abMax: v[13],
  bc2xaMin: 0, bc2xaMax: 0, cd2adMin: 0, cd2adMax: 0, name, id,
});
// initPatterns()
const PATTERNS: PatternDesc[] = [
  def([0.382, 0.5, 0.382, 0.886, 1.618, 2.618, 0.886, 0.886, 0, 0, 0, 0, 0, 0], "Bat", 0),
  def([0.786, 0.786, 0.382, 0.886, 1.618, 2.618, 1.272, 1.272, 0, 0, 0, 0, 0, 0], "Butterfly", 1),
  def([0, 0, 1.13, 1.618, 1.618, 2.24, 0, 0, 0.886, 1.13, 0, 0, 0, 0], "Shark", 2),
  def([0.382, 0.618, 0, 0, 0, 0, 0, 0, 0.786, 0.786, 1.13, 1.414, 0, 0], "Cypher", 3),
  def([0.382, 0.618, 0.382, 0.886, 2.24, 3.618, 1.618, 1.618, 0, 0, 0, 0, 0, 0], "Crab", 4),
  def([0.886, 0.886, 0.382, 0.886, 2.0, 3.618, 1.618, 1.618, 0, 0, 0, 0, 0, 0], "Deep Crab", 5),
  def([0.618, 0.618, 0.382, 0.886, 1.272, 1.618, 0.786, 0.786, 0, 0, 0, 0, 0, 0], "Gartley", 6),
];

export interface HpfSettings {
  zzAtrMultiplier: number; // 2.0
  zzAtrPeriod: number; // 50
  zzMaxPeriod: number; // 10
  zzMinPeriod: number; // 3
  zzRealtime: boolean; // true
  barsAnalyzed: number; // 300
  historyBars: number; // 1000
  maxSharedPoints: number; // 2
  slackRange: number; // 0.05
  slackSingular: number; // 0.10
  tooEarly: number; // 0.382
  tooLate: number; // 1.618
  puristPrz: boolean; // false
  timeFilterEarly: boolean; // false
  timeFilterLate: boolean; // false
  legBarsFilter: boolean; // true
  minLegBars: number; // 3
  minLegBarsRatio: number; // 0.25
  maxLegBarsRatio: number; // 3.0
  maxCdToXaBarsRatio: number; // 3.0
  show: string[]; // pattern names to look for
}
export const HPF_DEFAULTS: HpfSettings = {
  zzAtrMultiplier: 2.0, zzAtrPeriod: 50, zzMaxPeriod: 10, zzMinPeriod: 3, zzRealtime: true,
  barsAnalyzed: 300, historyBars: 1000, maxSharedPoints: 2, slackRange: 0.05, slackSingular: 0.1,
  tooEarly: 0.382, tooLate: 1.618, puristPrz: false, timeFilterEarly: false, timeFilterLate: false,
  legBarsFilter: true, minLegBars: 3, minLegBarsRatio: 0.25, maxLegBarsRatio: 3.0, maxCdToXaBarsRatio: 3.0,
  show: [...HPF_PATTERNS],
};

const PIVOT_TROUGH = -1;
const PIVOT_PEAK = 1;
const TIMELY_TOO_EARLY = 0;
const TIMELY_TOO_LATE = 2;
const TIMELY_OK = 1;
const BIG = 1e10;

interface PivotEvent { barIndex: number; price: number; kind: number }
export interface HpfMatch {
  bullish: boolean;
  xIndex: number; aIndex: number; bIndex: number; cIndex: number; dIndex: number;
  x: number; a: number; b: number; c: number; d: number;
  nearD: number; farD: number;
  patternIndex: number;
  pattern: string;
}
export interface HpfResult {
  confirmed: HpfMatch[];
  transient: HpfMatch[];
  projections: HpfMatch[];
  oneAhead: HpfMatch[];
  overshot: HpfMatch[];
  /** The zigzag over the analyzed window (0 = no pivot), for checking. */
  peaks: number[];
  troughs: number[];
}

const constraintActive = (minV: number, maxV: number) => minV !== 0 && maxV !== 0;

export function runHpf(candles: Candle[], s: HpfSettings = HPF_DEFAULTS, firstAbsIndex = 0): HpfResult {
  const effectiveSlack = (minV: number, maxV: number) => (minV === maxV ? s.slackSingular : s.slackRange);

  const isLegBarsValid = (xIdx: number, aIdx: number, bIdx: number, cIdx: number, dIdx: number) => {
    if (!s.legBarsFilter) return true;
    const xaBars = aIdx - xIdx, abBars = bIdx - aIdx, bcBars = cIdx - bIdx, cdBars = dIdx - cIdx;
    let ok = xaBars >= s.minLegBars && abBars >= s.minLegBars && bcBars >= s.minLegBars && cdBars >= s.minLegBars;
    if (ok && s.minLegBarsRatio > 0) ok = abBars / xaBars >= s.minLegBarsRatio && bcBars / abBars >= s.minLegBarsRatio && cdBars / bcBars >= s.minLegBarsRatio;
    if (ok && s.maxLegBarsRatio > 0) ok = abBars / xaBars <= s.maxLegBarsRatio && bcBars / abBars <= s.maxLegBarsRatio && cdBars / bcBars <= s.maxLegBarsRatio;
    if (ok && s.maxCdToXaBarsRatio > 0) ok = cdBars / xaBars <= s.maxCdToXaBarsRatio;
    return ok;
  };

  const harmonicWindow = (pat: PatternDesc, startsInTrough: boolean, X: number, A: number, B: number, C: number): [number, number] => {
    const XA = Math.abs(A - X), XC = Math.abs(X - C), AB = Math.abs(A - B), BC = Math.abs(C - B);
    let nearD = startsInTrough ? BIG : -BIG;
    let farD = startsInTrough ? -BIG : BIG;
    const apply = (nearVal: number, farVal: number) => {
      nearD = startsInTrough ? Math.min(nearD, nearVal) : Math.max(nearD, nearVal);
      farD = startsInTrough ? Math.max(farD, farVal) : Math.min(farD, farVal);
    };
    const leg = (minV: number, maxV: number, from: number, len: number) => {
      if (!constraintActive(minV, maxV)) return;
      const sl = effectiveSlack(minV, maxV);
      apply(startsInTrough ? from - (minV - sl) * len : from + (minV - sl) * len, startsInTrough ? from - (maxV + sl) * len : from + (maxV + sl) * len);
    };
    leg(pat.cd2bcMin, pat.cd2bcMax, C, BC);
    leg(pat.ad2xaMin, pat.ad2xaMax, A, XA);
    leg(pat.cd2xcMin, pat.cd2xcMax, C, XC);
    leg(pat.cd2abMin, pat.cd2abMax, C, AB);
    if (constraintActive(pat.cd2adMin, pat.cd2adMax)) {
      const sl = effectiveSlack(pat.cd2adMin, pat.cd2adMax);
      if (pat.cd2adMin - sl !== 1.0 && pat.cd2adMax + sl !== 1.0) {
        const v1 = Math.abs((C - (pat.cd2adMin - sl) * A) / (pat.cd2adMin - sl - 1.0));
        const v2 = Math.abs((C - (pat.cd2adMax + sl) * A) / (pat.cd2adMax + sl - 1.0));
        apply(startsInTrough ? Math.max(v1, v2) : Math.min(v1, v2), startsInTrough ? Math.min(v1, v2) : Math.max(v1, v2));
      }
    }
    return [nearD, farD];
  };

  const isPuristPRZ = (pat: PatternDesc, startsInTrough: boolean, X: number, A: number, B: number, C: number, nearD: number, farD: number) => {
    let ok = true;
    const XA = Math.abs(A - X), XC = Math.abs(X - C), AB = Math.abs(A - B), BC = Math.abs(C - B);
    const chk = (minV: number, maxV: number, from: number, len: number) => {
      if (!ok || !constraintActive(minV, maxV)) return;
      const nearRatio = startsInTrough ? from - minV * len : from + minV * len;
      const farRatio = startsInTrough ? from - maxV * len : from + maxV * len;
      ok = startsInTrough ? nearD >= farRatio && nearRatio >= farD : nearD <= farRatio && nearRatio <= farD;
    };
    chk(pat.cd2bcMin, pat.cd2bcMax, C, BC);
    chk(pat.ad2xaMin, pat.ad2xaMax, A, XA);
    chk(pat.cd2xcMin, pat.cd2xcMax, C, XC);
    chk(pat.cd2abMin, pat.cd2abMax, C, AB);
    if (ok && constraintActive(pat.cd2adMin, pat.cd2adMax) && pat.cd2adMin !== 1.0 && pat.cd2adMax !== 1.0) {
      const v1 = Math.abs((C - pat.cd2adMin * A) / (pat.cd2adMin - 1.0));
      const v2 = Math.abs((C - pat.cd2adMax * A) / (pat.cd2adMax - 1.0));
      const nearRatio = startsInTrough ? Math.max(v1, v2) : Math.min(v1, v2);
      const farRatio = startsInTrough ? Math.min(v1, v2) : Math.max(v1, v2);
      ok = startsInTrough ? nearD >= farRatio && nearRatio >= farD : nearD <= farRatio && nearRatio <= farD;
    }
    return ok;
  };

  const patternTimeliness = (xIdx: number, _a: number, bIdx: number, _c: number, dIdx: number) => {
    const baseBars = bIdx - xIdx;
    const fixBar = bIdx;
    return dIdx < fixBar + Math.floor(s.tooEarly * baseBars) ? TIMELY_TOO_EARLY : dIdx < fixBar + Math.ceil(s.tooLate * baseBars) ? TIMELY_OK : TIMELY_TOO_LATE;
  };
  const matchAllowedMatched = (pat: PatternDesc, m: HpfMatch) => {
    let ok = true;
    if (s.puristPrz) ok = isPuristPRZ(pat, m.bullish, m.x, m.a, m.b, m.c, m.nearD, m.farD);
    if (ok && (s.timeFilterEarly || s.timeFilterLate)) {
      const t = patternTimeliness(m.xIndex, m.aIndex, m.bIndex, m.cIndex, m.dIndex);
      ok = !(s.timeFilterEarly && t === TIMELY_TOO_EARLY);
      ok = ok && !(s.timeFilterLate && t === TIMELY_TOO_LATE);
    }
    return ok;
  };
  const matchAllowedUndershot = (pat: PatternDesc, m: HpfMatch, currentBarAbs: number) => {
    let ok = true;
    if (s.puristPrz) ok = isPuristPRZ(pat, m.bullish, m.x, m.a, m.b, m.c, m.nearD, m.farD);
    if (ok && s.timeFilterLate) ok = patternTimeliness(m.xIndex, m.aIndex, m.bIndex, m.cIndex, currentBarAbs) !== TIMELY_TOO_LATE;
    return ok;
  };

  // ---- the indicator's last-bar run ----
  const histCount = Math.min(s.historyBars, candles.length);
  const win = candles.slice(candles.length - histCount);
  const barArr = win.map((_, i) => firstAbsIndex + candles.length - histCount + i);
  const openArr = win.map((k) => k.open);
  const highArr = win.map((k) => k.high);
  const lowArr = win.map((k) => k.low);
  const closeArr = win.map((k) => k.close);
  const count = win.length;
  const peaks = new Array<number>(count).fill(0);
  const troughs = new Array<number>(count).fill(0);
  const out: HpfResult = { confirmed: [], transient: [], projections: [], oneAhead: [], overshot: [], peaks, troughs };
  if (count === 0) return out;

  // buildZigZag
  if (count > 1) {
    let zzLastDirection = false;
    let realtimeChange = false;
    let lastIndex = 0, lastIndex2 = 0, contraIndex = 0;
    let atr = 0.0;
    troughs[0] = lowArr[0];
    let limit = count - 1 - (s.zzRealtime ? 0 : 1);
    if (limit < 1) limit = 1;
    for (let bar = 1; bar <= limit; bar++) {
      const realtimeBar = bar === count - 1;
      if (!realtimeBar) {
        const tr = Math.max(highArr[bar], closeArr[bar - 1]) - Math.min(lowArr[bar], closeArr[bar - 1]);
        atr += (tr - atr) * (2.0 / (1.0 + s.zzAtrPeriod));
        if (realtimeChange && s.zzRealtime) {
          if (zzLastDirection) peaks[lastIndex] = highArr[lastIndex];
          else troughs[lastIndex] = lowArr[lastIndex];
          peaks[count - 1] = 0;
          troughs[count - 1] = 0;
          realtimeChange = false;
        }
        troughs[bar] = 0;
        peaks[bar] = 0;
      }
      let shouldntChange = bar - lastIndex < s.zzMinPeriod;
      const shallChange = bar - lastIndex > s.zzMaxPeriod;
      let mustChange = false, shouldChange = false, canChange = false;
      if (zzLastDirection) {
        mustChange = lowArr[bar] < lowArr[lastIndex2];
        shouldChange = peaks[lastIndex] - lowArr[bar] > atr * s.zzAtrMultiplier;
        canChange = lowArr[bar] < lowArr[contraIndex];
      } else {
        mustChange = highArr[bar] > highArr[lastIndex2];
        shouldChange = highArr[bar] - troughs[lastIndex] > atr * s.zzAtrMultiplier;
        canChange = highArr[bar] > highArr[contraIndex];
      }
      let changeNow = mustChange || (canChange && shouldChange && !shouldntChange);
      if (realtimeBar && s.zzRealtime) {
        if (zzLastDirection) {
          let updated = false;
          if (!realtimeChange && highArr[bar] > peaks[lastIndex]) {
            peaks[lastIndex] = 0;
            peaks[bar] = highArr[bar];
            realtimeChange = true;
            updated = true;
          }
          if (!updated && realtimeChange && highArr[bar] > peaks[bar]) peaks[bar] = highArr[bar];
        } else {
          let updated = false;
          if (!realtimeChange && lowArr[bar] < troughs[lastIndex]) {
            troughs[lastIndex] = 0;
            troughs[bar] = lowArr[bar];
            realtimeChange = true;
            updated = true;
          }
          if (!updated && realtimeChange && lowArr[bar] < troughs[bar]) troughs[bar] = lowArr[bar];
        }
      } else {
        if (canChange) contraIndex = bar;
        if (zzLastDirection) {
          if (highArr[bar] > peaks[lastIndex]) {
            peaks[lastIndex] = 0;
            peaks[bar] = highArr[bar];
            if (openArr[bar] > closeArr[bar]) {
              shouldntChange = 0 < s.zzMinPeriod;
              shouldChange = peaks[bar] - lowArr[bar] > atr * s.zzAtrMultiplier;
              changeNow = mustChange || (canChange && shouldChange && !shouldntChange);
              if (changeNow) {
                troughs[bar] = lowArr[bar];
                zzLastDirection = false;
                lastIndex2 = bar;
              }
            } else if (changeNow) {
              peaks[lastIndex] = highArr[lastIndex];
              troughs[bar] = lowArr[bar];
              lastIndex2 = bar;
            }
            lastIndex = bar;
            contraIndex = bar;
          } else if (changeNow) {
            troughs[bar] = lowArr[bar];
            zzLastDirection = false;
            lastIndex2 = lastIndex;
            lastIndex = bar;
            contraIndex = bar;
          } else if (shallChange) {
            let startSkip = troughs[lastIndex] === 0 ? 0 : 1;
            if (openArr[lastIndex] < closeArr[lastIndex] && startSkip === 0) startSkip += 1;
            let minIdx = lastIndex + startSkip;
            if (minIdx <= bar) {
              for (let probe = lastIndex + startSkip; probe <= bar; probe++) if (lowArr[probe] <= lowArr[minIdx]) minIdx = probe;
              troughs[minIdx] = lowArr[minIdx];
              zzLastDirection = false;
              lastIndex2 = lastIndex;
              lastIndex = minIdx;
              contraIndex = minIdx;
            }
          }
        } else {
          if (lowArr[bar] < troughs[lastIndex]) {
            troughs[lastIndex] = 0;
            troughs[bar] = lowArr[bar];
            if (openArr[bar] < closeArr[bar]) {
              shouldntChange = 0 < s.zzMinPeriod;
              shouldChange = highArr[bar] - troughs[bar] > atr * s.zzAtrMultiplier;
              changeNow = mustChange || (canChange && shouldChange && !shouldntChange);
              if (changeNow) {
                peaks[bar] = highArr[bar];
                zzLastDirection = true;
                lastIndex2 = bar;
              }
            } else if (changeNow) {
              troughs[lastIndex] = lowArr[lastIndex];
              peaks[bar] = highArr[bar];
              lastIndex2 = bar;
            }
            lastIndex = bar;
            contraIndex = bar;
          } else if (changeNow) {
            peaks[bar] = highArr[bar];
            zzLastDirection = true;
            lastIndex2 = lastIndex;
            lastIndex = bar;
            contraIndex = bar;
          } else if (shallChange) {
            let startSkip = peaks[lastIndex] === 0 ? 0 : 1;
            if (openArr[lastIndex] > closeArr[lastIndex] && startSkip === 0) startSkip += 1;
            let maxIdx = lastIndex + startSkip;
            if (maxIdx <= bar) {
              for (let probe = lastIndex + startSkip; probe <= bar; probe++) if (highArr[probe] >= highArr[maxIdx]) maxIdx = probe;
              peaks[maxIdx] = highArr[maxIdx];
              zzLastDirection = true;
              lastIndex2 = lastIndex;
              lastIndex = maxIdx;
              contraIndex = maxIdx;
            }
          }
        }
        peaks[count - 1] = 0;
        troughs[count - 1] = 0;
      }
    }
  }

  const firstNonZeroFrom = (start: number, src: number[]): number | null => {
    if (src.length > 0 && start >= 0) for (let i = start; i >= 0; i--) if (src[i] !== 0) return i;
    return null;
  };
  const lastPeakIdx = firstNonZeroFrom(peaks.length - 1, peaks);
  const lastTroughIdx = firstNonZeroFrom(troughs.length - 1, troughs);
  if (lastPeakIdx === null || lastTroughIdx === null) return out;

  let endsInTrough = lastTroughIdx > lastPeakIdx;
  if (lastTroughIdx === lastPeakIdx) {
    // zigzagDirection
    let lp = firstNonZeroFrom(lastPeakIdx - 1, peaks);
    let lt = firstNonZeroFrom(lastPeakIdx - 1, troughs);
    while (lp !== null && lt !== null && lp === lt) {
      lp = firstNonZeroFrom(lp - 1, peaks);
      lt = firstNonZeroFrom(lt - 1, troughs);
    }
    const dir = lp === null || lt === null ? 0 : lp < lt ? -1 : 1;
    if (dir === -1) endsInTrough = true;
    else if (dir === 1) endsInTrough = false;
  }
  const lastPeakAbs = barArr[lastPeakIdx];
  const lastTroughAbs = barArr[lastTroughIdx];
  const currentBarAbs = barArr[barArr.length - 1];
  const searchStartBar = Math.max(barArr[0], currentBarAbs - s.barsAnalyzed);

  // buildEvents
  const events: PivotEvent[] = [];
  for (let i = 0; i < count; i++) {
    const pk = peaks[i], tr = troughs[i];
    if (pk === 0 && tr === 0) continue;
    const absBar = barArr[i];
    if (pk !== 0 && tr !== 0) {
      if (closeArr[i] >= openArr[i]) {
        events.push({ barIndex: absBar, price: tr, kind: PIVOT_TROUGH });
        events.push({ barIndex: absBar, price: pk, kind: PIVOT_PEAK });
      } else {
        events.push({ barIndex: absBar, price: pk, kind: PIVOT_PEAK });
        events.push({ barIndex: absBar, price: tr, kind: PIVOT_TROUGH });
      }
    } else if (tr !== 0) events.push({ barIndex: absBar, price: tr, kind: PIVOT_TROUGH });
    else events.push({ barIndex: absBar, price: pk, kind: PIVOT_PEAK });
  }

  const countCoreMatches = (a: HpfMatch, b: HpfMatch) =>
    (a.xIndex === b.xIndex ? 1 : 0) + (a.aIndex === b.aIndex ? 1 : 0) + (a.bIndex === b.bIndex ? 1 : 0) + (a.cIndex === b.cIndex ? 1 : 0);
  const overlapsStored = (m: HpfMatch, persistent: HpfMatch[], transient: HpfMatch[]) => {
    for (const list of [persistent, transient]) {
      for (const stored of list) {
        let n = countCoreMatches(m, stored);
        if (n >= 4) return true;
        if (stored.dIndex === m.dIndex) n += 1;
        if (n > s.maxSharedPoints) return true;
      }
    }
    return false;
  };
  const projectionConflicts = (m: HpfMatch, accepted: HpfMatch[]) => accepted.some((st) => countCoreMatches(m, st) > s.maxSharedPoints);

  for (let patternIndex = 0; patternIndex < PATTERNS.length; patternIndex++) {
    const pat = PATTERNS[patternIndex];
    if (!s.show.includes(pat.name)) continue;
    const matched: HpfMatch[] = [];
    const undershot: HpfMatch[] = [];
    const overshot: HpfMatch[] = [];
    const mk = (bull: boolean, xi: number, ai: number, bi: number, ci: number, di: number, X: number, A: number, B: number, C: number, D: number, nD: number, fD: number): HpfMatch => ({
      bullish: bull, xIndex: xi, aIndex: ai, bIndex: bi, cIndex: ci, dIndex: di, x: X, a: A, b: B, c: C, d: D, nearD: nD, farD: fD, patternIndex, pattern: pat.name,
    });

    // findPatternCandidates
    const eventCount = events.length;
    if (eventCount >= 4) {
      const ab2xaC = constraintActive(pat.ab2xaMin, pat.ab2xaMax);
      const bc2abC = constraintActive(pat.bc2abMin, pat.bc2abMax);
      const xc2xaC = constraintActive(pat.xc2xaMin, pat.xc2xaMax);
      const bc2xaC = constraintActive(pat.bc2xaMin, pat.bc2xaMax);
      const ab2xaS = effectiveSlack(pat.ab2xaMin, pat.ab2xaMax);
      const bc2abS = effectiveSlack(pat.bc2abMin, pat.bc2abMax);
      const xc2xaS = effectiveSlack(pat.xc2xaMin, pat.xc2xaMax);
      const bc2xaS = effectiveSlack(pat.bc2xaMin, pat.bc2xaMax);
      const lastEventIndex = eventCount - 1;
      for (let xi = 0; xi <= eventCount - 4; xi++) {
        const xEv = events[xi];
        if (xEv.barIndex < searchStartBar) continue;
        const startsInTrough = xEv.kind === PIVOT_TROUGH;
        const X = xEv.price;
        let extremeA = startsInTrough ? -BIG : BIG;
        let xBroken = false;
        for (let ai = xi + 1; ai <= eventCount - 3; ai++) {
          const aEv = events[ai];
          if (aEv.kind === xEv.kind) {
            if ((startsInTrough && aEv.price < X) || (!startsInTrough && aEv.price > X)) {
              xBroken = true;
              break;
            }
            continue;
          }
          if (xBroken) break;
          const A = aEv.price;
          if ((startsInTrough && A < extremeA) || (!startsInTrough && A > extremeA)) continue;
          extremeA = A;
          const XA = Math.abs(A - X);
          if (XA === 0) continue;
          let extremeB = startsInTrough ? BIG : -BIG;
          let aBroken = false;
          for (let bi = ai + 1; bi <= eventCount - 2; bi++) {
            const bEv = events[bi];
            if (bEv.kind === aEv.kind) {
              if ((startsInTrough && bEv.price > A) || (!startsInTrough && bEv.price < A)) {
                aBroken = true;
                break;
              }
              continue;
            }
            if (aBroken) break;
            const B = bEv.price;
            if ((startsInTrough && B > extremeB) || (!startsInTrough && B < extremeB)) continue;
            extremeB = B;
            const AB = Math.abs(A - B);
            if (AB === 0) continue;
            const ab2xa = AB / XA;
            if (ab2xaC && ab2xa < pat.ab2xaMin - ab2xaS) continue;
            if (ab2xaC && ab2xa > pat.ab2xaMax + ab2xaS) break;
            let extremeC = startsInTrough ? -BIG : BIG;
            let bBroken = false;
            for (let ci = bi + 1; ci <= lastEventIndex; ci++) {
              const cEv = events[ci];
              if (cEv.kind === bEv.kind) {
                if ((startsInTrough && cEv.price < B) || (!startsInTrough && cEv.price > B)) {
                  bBroken = true;
                  break;
                }
                continue;
              }
              if (bBroken) break;
              const C = cEv.price;
              if ((startsInTrough && C < extremeC) || (!startsInTrough && C > extremeC)) continue;
              extremeC = C;
              const BC = Math.abs(C - B);
              const XC = Math.abs(X - C);
              if (BC === 0 || XC === 0) continue;
              const bc2ab = BC / AB, xc2xa = XC / XA, bc2xa = BC / XA;
              if ((bc2abC && bc2ab < pat.bc2abMin - bc2abS) || (xc2xaC && xc2xa < pat.xc2xaMin - xc2xaS) || (bc2xaC && bc2xa < pat.bc2xaMin - bc2xaS)) continue;
              if ((bc2abC && bc2ab > pat.bc2abMax + bc2abS) || (xc2xaC && xc2xa > pat.xc2xaMax + xc2xaS) || (bc2xaC && bc2xa > pat.bc2xaMax + bc2xaS)) break;
              let lastExtremeC = true;
              for (let f = ci + 1; f <= lastEventIndex; f++) {
                const pC = events[f];
                if (pC.kind === cEv.kind && ((startsInTrough && pC.price > C) || (!startsInTrough && pC.price < C))) {
                  lastExtremeC = false;
                  break;
                }
              }
              let [nearD, farD] = harmonicWindow(pat, startsInTrough, X, A, B, C);
              nearD = Math.max(nearD, 0.0);
              farD = Math.max(farD, 0.0);
              if (nearD <= 0 && farD <= 0) continue;
              if ((startsInTrough && farD > nearD) || (!startsInTrough && farD < nearD)) continue;
              let extremeD = startsInTrough ? BIG : -BIG;
              let producedProjection = false;
              for (let di = ci + 1; di <= lastEventIndex; di++) {
                const dEv = events[di];
                if (dEv.kind === cEv.kind) {
                  if ((!startsInTrough && dEv.price < C) || (startsInTrough && dEv.price > C)) break;
                  continue;
                }
                const D = dEv.price;
                if ((startsInTrough && D > extremeD) || (!startsInTrough && D < extremeD)) continue;
                extremeD = D;
                let lastExtremeD = true;
                for (let f = di + 1; f <= lastEventIndex; f++) {
                  const pD = events[f];
                  if (pD.kind === dEv.kind && ((!startsInTrough && pD.price > D) || (startsInTrough && pD.price < D))) {
                    lastExtremeD = false;
                    break;
                  }
                }
                const m = mk(startsInTrough, xEv.barIndex, aEv.barIndex, bEv.barIndex, cEv.barIndex, dEv.barIndex, X, A, B, C, D, nearD, farD);
                if (!isLegBarsValid(m.xIndex, m.aIndex, m.bIndex, m.cIndex, m.dIndex)) continue;
                if ((startsInTrough && D > nearD) || (!startsInTrough && D < nearD)) {
                  if (lastExtremeC && lastExtremeD && matchAllowedUndershot(pat, m, currentBarAbs)) {
                    undershot.push(m);
                    producedProjection = true;
                    break;
                  }
                } else if ((startsInTrough && D < farD) || (!startsInTrough && D > farD)) {
                  if (matchAllowedMatched(pat, m)) overshot.push(m);
                  break;
                } else if (matchAllowedMatched(pat, m)) matched.push(m);
              }
              const oneAheadC = startsInTrough
                ? cEv.barIndex === lastPeakAbs && lastTroughAbs <= lastPeakAbs
                : cEv.barIndex === lastTroughAbs && lastPeakAbs <= lastTroughAbs;
              if (!producedProjection && lastExtremeC && oneAheadC) {
                const p = mk(startsInTrough, xEv.barIndex, aEv.barIndex, bEv.barIndex, cEv.barIndex, currentBarAbs, X, A, B, C, nearD, nearD, farD);
                if (isLegBarsValid(p.xIndex, p.aIndex, p.bIndex, p.cIndex, p.dIndex) && matchAllowedUndershot(pat, p, currentBarAbs)) undershot.push(p);
              }
            }
          }
        }
      }
    }

    // processPatternResults
    const acceptedPersistent: HpfMatch[] = [];
    const acceptedTransient: HpfMatch[] = [];
    matched.sort((p, q) => p.dIndex - q.dIndex);
    for (const m of matched) {
      if (overlapsStored(m, acceptedPersistent, acceptedTransient)) continue;
      const activeSwing = (endsInTrough && m.bullish && m.dIndex === lastTroughAbs) || (!endsInTrough && !m.bullish && m.dIndex === lastPeakAbs);
      if (activeSwing) {
        acceptedTransient.push(m);
        out.transient.push(m);
      } else {
        acceptedPersistent.push(m);
        out.confirmed.push(m);
      }
    }
    undershot.sort((p, q) => p.nearD - q.nearD);
    const bearAcc: HpfMatch[] = [];
    const bullAcc: HpfMatch[] = [];
    for (const m of undershot) {
      if (!m.bullish && !overlapsStored(m, acceptedPersistent, acceptedTransient) && !projectionConflicts(m, bearAcc)) {
        const oneAhead = m.cIndex === lastTroughAbs && lastPeakAbs <= lastTroughAbs;
        bearAcc.push(m);
        (oneAhead ? out.oneAhead : out.projections).push(m);
      }
    }
    for (let r = undershot.length - 1; r >= 0; r--) {
      const m = undershot[r];
      if (m.bullish && !overlapsStored(m, acceptedPersistent, acceptedTransient) && !projectionConflicts(m, bullAcc)) {
        const oneAhead = m.cIndex === lastPeakAbs && lastTroughAbs <= lastPeakAbs;
        bullAcc.push(m);
        (oneAhead ? out.oneAhead : out.projections).push(m);
      }
    }
    overshot.sort((p, q) => p.dIndex - q.dIndex);
    const accOver: HpfMatch[] = [];
    for (const m of overshot) {
      if (!overlapsStored(m, acceptedPersistent, acceptedTransient) && !projectionConflicts(m, accOver)) {
        accOver.push(m);
        out.overshot.push(m);
      }
    }
  }
  return out;
}
