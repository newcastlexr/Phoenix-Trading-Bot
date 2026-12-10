// Volume profile of a stretch of candles (like TradingView's Auto Anchored
// Volume Profile): each candle's volume is spread evenly over the price rows
// its high-low range covers. POC = the row with the most volume. Value area =
// grown out from the POC, adding whichever neighbouring row holds more
// volume, until it holds vaPct of the total.
import type { Candle } from "../types.js";

export interface Profile {
  poc: number;
  vah: number;
  val: number;
}

export function volumeProfile(c: Candle[], rows = 100, vaPct = 0.7): Profile | null {
  if (!c.length) return null;
  const lo = Math.min(...c.map((x) => x.low));
  const hi = Math.max(...c.map((x) => x.high));
  if (!(hi > lo)) return null;
  const step = (hi - lo) / rows;
  const vol = new Array(rows).fill(0);
  for (const x of c) {
    if (!(x.volume > 0)) continue;
    const a = Math.min(rows - 1, Math.floor((x.low - lo) / step));
    const b = Math.min(rows - 1, Math.floor((x.high - lo) / step));
    if (a === b) {
      vol[a] += x.volume;
      continue;
    }
    const span = x.high - x.low;
    for (let r = a; r <= b; r++) {
      const top = Math.min(x.high, lo + (r + 1) * step);
      const bot = Math.max(x.low, lo + r * step);
      if (top > bot) vol[r] += (x.volume * (top - bot)) / span;
    }
  }
  const total = vol.reduce((s, v) => s + v, 0);
  if (!(total > 0)) return null;
  let p = 0;
  for (let r = 1; r < rows; r++) if (vol[r] > vol[p]) p = r;
  let up = p;
  let dn = p;
  let inside = vol[p];
  while (inside < vaPct * total && (up < rows - 1 || dn > 0)) {
    const above = up < rows - 1 ? vol[up + 1] : -1;
    const below = dn > 0 ? vol[dn - 1] : -1;
    if (above >= below) inside += vol[++up];
    else inside += vol[--dn];
  }
  return { poc: lo + (p + 0.5) * step, vah: lo + (up + 1) * step, val: lo + dn * step };
}

const DAY = 86400;
/** Which period a candle belongs to: UTC days, or weeks starting Monday 00:00 UTC. */
export function periodKey(t: number, period: "day" | "week"): number {
  return period === "day" ? Math.floor(t / DAY) : Math.floor((t - 4 * DAY) / (7 * DAY));
}

/** For each candle: the finished previous period's profile (null until one exists). */
export function priorProfiles(c: Candle[], period: "day" | "week"): Array<Profile | null> {
  const out: Array<Profile | null> = new Array(c.length).fill(null);
  let start = 0;
  let prev: Profile | null = null;
  for (let i = 0; i < c.length; i++) {
    if (i > 0 && periodKey(c[i].time, period) !== periodKey(c[i - 1].time, period)) {
      // The first period is only partly loaded, so it never counts.
      prev = start > 0 ? volumeProfile(c.slice(start, i)) : null;
      start = i;
    }
    out[i] = prev;
  }
  return out;
}
