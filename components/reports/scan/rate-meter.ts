/** Samples the report score over time so the chart can scroll during the scan. */

export interface MeterInput {
  /** Null until the first sentence's rating is shown. */
  score: number | null;
  done: boolean;
}

export interface MeterPoint {
  t: number;
  v: number;
  /** How much the value moved since the previous point (the "volume" bar). */
  vol: number;
  up: boolean;
}

const POINT_MS = 200;
const KEEP = 600;

export class RateMeter {
  points: MeterPoint[] = [];
  /** The value shown now, or null before the first rating. */
  cur: number | null = null;
  /** First, highest and lowest recorded score. */
  open: number | null = null;
  hi = 0;
  lo = 1;
  settled = false;
  settledAt: number | null = null;
  private moved = 0;
  private lastPoint = 0;
  private listeners = new Set<() => void>();

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  step(input: MeterInput, now: number) {
    const { score, done } = input;
    if (this.settled || score === null) return;
    if (this.cur === null) {
      this.open = score;
      this.lastPoint = now - POINT_MS;
    }
    this.hi = Math.max(this.hi, score);
    this.lo = Math.min(this.lo, score);
    if (this.cur !== null) this.moved += Math.abs(score - this.cur);
    this.cur = score;
    if (done) {
      this.settled = true;
      this.settledAt = now;
    }
    if (now - this.lastPoint >= POINT_MS || done) {
      const prev = this.points[this.points.length - 1];
      this.points.push({ t: now, v: score, vol: this.moved, up: prev ? score >= prev.v : true });
      if (this.points.length > KEEP) this.points.splice(0, this.points.length - KEEP);
      this.moved = 0;
      this.lastPoint = now;
    }
    this.listeners.forEach((fn) => fn());
  }
}

export const METER_POINT_MS = POINT_MS;
