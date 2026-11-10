import type { Candle } from "../types.js";

/**
 * Harmonic XABCD patterns, written from the standard (Scott Carney) ratios.
 *
 * Swings: a pivot high is a candle whose high is above the k candles
 * before it and not below the k after it (lows mirrored); it's only known
 * k candles later. Pivots are joined into a zigzag of alternating highs
 * and lows (two highs in a row keep the higher one).
 *
 * A setup is the last four zigzag swings X, A, B, C whose ratios fit a
 * pattern; D is then PROJECTED from the pattern's defining ratio, and the
 * trade waits for price to come to it (like MRC trading its line):
 *
 *   pattern     B (AB/XA)      C (BC/AB)      D                     CD/BC check
 *   Gartley     0.618          0.382-0.886    0.786 XA from A       1.13-1.618
 *   Bat         0.382-0.5      0.382-0.886    0.886 XA from A       1.618-2.618
 *   Butterfly   0.786          0.382-0.886    1.272 XA from A       1.618-2.24
 *   Crab        0.382-0.618    0.382-0.886    1.618 XA from A       2.24-3.618
 *   Cypher      0.382-0.618    C = 1.272-1.414 XA past A (XC/XA)     -
 *                                             0.786 XC from C
 *
 * Every ratio may miss by up to `tolerance` (relative). Score = 100 x
 * (1 - average miss), so a perfect pattern scores 100.
 */
export type HarmonicType = "gartley" | "bat" | "butterfly" | "crab" | "cypher";

export interface Swing {
  idx: number; // candle index of the pivot
  price: number;
  high: boolean;
  confirm: number; // index of the candle that confirms it (idx + k)
}

/** All pivots for strength k, in candle order. Same result whatever comes after `confirm`. */
export function findPivots(c: Candle[], k: number): Swing[] {
  const out: Swing[] = [];
  for (let j = k; j + k < c.length; j++) {
    let hi = true;
    let lo = true;
    for (let m = j - k; m <= j + k && (hi || lo); m++) {
      if (m === j) continue;
      if (m < j ? c[m].high >= c[j].high : c[m].high > c[j].high) hi = false;
      if (m < j ? c[m].low <= c[j].low : c[m].low < c[j].low) lo = false;
    }
    if (hi) out.push({ idx: j, price: c[j].high, high: true, confirm: j + k });
    if (lo) out.push({ idx: j, price: c[j].low, high: false, confirm: j + k });
  }
  return out;
}

/** Zigzag of the pivots already confirmed by the close of candle `lastIdx`. */
export function zigzag(pivots: Swing[], lastIdx: number): Swing[] {
  const zz: Swing[] = [];
  for (const p of pivots) {
    if (p.confirm > lastIdx) break; // confirm grows with idx
    const last = zz[zz.length - 1];
    if (last && last.high === p.high) {
      if (p.high ? p.price > last.price : p.price < last.price) zz[zz.length - 1] = p;
    } else zz.push(p);
  }
  return zz;
}

interface Def {
  b: [number, number]; // AB/XA
  c: [number, number]; // BC/AB (Cypher: XC/XA)
  d: number; // D ratio
  cd?: [number, number]; // CD/BC
}
const DEFS: Record<HarmonicType, Def> = {
  gartley: { b: [0.618, 0.618], c: [0.382, 0.886], d: 0.786, cd: [1.13, 1.618] },
  bat: { b: [0.382, 0.5], c: [0.382, 0.886], d: 0.886, cd: [1.618, 2.618] },
  butterfly: { b: [0.786, 0.786], c: [0.382, 0.886], d: 1.272, cd: [1.618, 2.24] },
  crab: { b: [0.382, 0.618], c: [0.382, 0.886], d: 1.618, cd: [2.24, 3.618] },
  cypher: { b: [0.382, 0.618], c: [1.272, 1.414], d: 0.786 },
};

/** How far v misses [lo, hi], relative (0 inside). */
const miss = (v: number, [lo, hi]: [number, number]) => (v < lo ? (lo - v) / lo : v > hi ? (v - hi) / hi : 0);

export interface HarmonicSetup {
  type: HarmonicType;
  bull: boolean;
  k: number;
  x: Swing;
  a: Swing;
  b: Swing;
  c: Swing;
  d: number; // projected D: the entry level
  score: number;
  t1: number;
  t2: number;
}

export interface HarmonicOpts {
  tolerance: number; // e.g. 0.15
  minScore: number; // e.g. 90
  types: HarmonicType[];
  target1: number; // of AD, from D (e.g. 0.618)
  target2: number; // e.g. 1.272
  maxWait: number; // candles after C, as a multiple of the longest leg (e.g. 1.5)
}

/**
 * Setups armed at the close of candle `lastIdx`: X-A-B-C fit a pattern,
 * and since C price hasn't gone past C or reached D yet, within the wait
 * window. The trade triggers when price then reaches `d`.
 */
export function harmonicSetups(c: Candle[], lastIdx: number, pivotsByK: Map<number, Swing[]>, o: HarmonicOpts): HarmonicSetup[] {
  const out: HarmonicSetup[] = [];
  for (const [k, pivots] of pivotsByK) {
    const zz = zigzag(pivots, lastIdx);
    if (zz.length < 4) continue;
    const [x, a, b, cc] = zz.slice(-4);
    const bull = !x.high; // X low, A high, B low, C high
    if (bull ? !(a.high && !b.high && cc.high) : !(!a.high && b.high && !cc.high)) continue;
    const dir = bull ? 1 : -1;
    const xa = Math.abs(a.price - x.price);
    const ab = Math.abs(a.price - b.price);
    const bc = Math.abs(cc.price - b.price);
    if (!(xa > 0 && ab > 0 && bc > 0)) continue;
    const rB = ab / xa;
    const longestLeg = Math.max(a.idx - x.idx, b.idx - a.idx, cc.idx - b.idx);
    if (lastIdx - cc.idx > o.maxWait * longestLeg) continue;

    let best: HarmonicSetup | null = null;
    for (const type of o.types) {
      const def = DEFS[type];
      const eB = miss(rB, def.b);
      let eC: number;
      let d: number;
      const errs: number[] = [eB];
      if (type === "cypher") {
        if (dir * (cc.price - a.price) <= 0) continue; // C must go past A
        const xc = Math.abs(cc.price - x.price);
        eC = miss(xc / xa, def.c);
        d = cc.price - dir * def.d * xc;
        errs.push(eC);
      } else {
        if (dir * (a.price - cc.price) <= 0) continue; // C stays below A (bull)
        eC = miss(bc / ab, def.c);
        d = a.price - dir * def.d * xa;
        errs.push(eC);
        errs.push(miss(Math.abs(cc.price - d) / bc, def.cd!));
      }
      if (errs.some((e) => e > o.tolerance)) continue;
      const score = 100 * (1 - errs.reduce((s, e) => s + e, 0) / errs.length);
      if (score < o.minScore || (best && best.score >= score)) continue;
      const ad = Math.abs(a.price - d);
      best = { type, bull, k, x, a, b, c: cc, d, score, t1: d + dir * o.target1 * ad, t2: d + dir * o.target2 * ad };
    }
    if (!best) continue;
    // Still armed? Since C: no new extreme past C, and D not touched yet.
    let armed = true;
    for (let m = cc.idx + 1; m <= lastIdx && armed; m++) {
      if (bull ? c[m].high > cc.price || c[m].low <= best.d : c[m].low < cc.price || c[m].high >= best.d) armed = false;
    }
    if (armed) out.push(best);
  }
  return out.sort((p, q) => q.score - p.score);
}
