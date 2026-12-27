import type { LatencySummary } from "../protocol";

const GROWTH = 1.03;
const OVERFLOW = 374;

export function histogram() {
  return { buckets: new Uint32Array(OVERFLOW + 1), count: 0, sum: 0, min: Infinity, max: 0 };
}

export type Histogram = ReturnType<typeof histogram>;

export function record(h: Histogram, ms: number) {
  const i = ms < 1 ? 0 : Math.min(OVERFLOW, Math.floor(Math.log(ms) / Math.log(GROWTH)) + 1);
  h.buckets[i] = (h.buckets[i] ?? 0) + 1;
  h.count++;
  h.sum += ms;
  h.min = Math.min(h.min, ms);
  h.max = Math.max(h.max, ms);
}

export function merge(h: Histogram, other: Histogram) {
  for (const [i, count] of other.buckets.entries()) h.buckets[i] = (h.buckets[i] ?? 0) + count;
  h.count += other.count;
  h.sum += other.sum;
  h.min = Math.min(h.min, other.min);
  h.max = Math.max(h.max, other.max);
}

/** What was recorded in `h` after `earlier`, a copy of it. A runner that restarts can have less than before. */
export function since(h: Histogram, earlier: Histogram): Histogram {
  return {
    buckets: h.buckets.map((count, i) => Math.max(0, count - (earlier.buckets[i] ?? 0))),
    count: Math.max(0, h.count - earlier.count), sum: h.sum - earlier.sum, min: h.min, max: h.max,
  };
}

export function quantile(h: Histogram, q: number) {
  if (!h.count) return null;
  let rank = Math.max(1, Math.ceil(q * h.count));
  for (const [i, count] of h.buckets.entries()) {
    rank -= count;
    if (rank <= 0) {
      const midpoint = i === 0 ? 0.5 : GROWTH ** (i - 0.5);
      return Math.min(h.max, Math.max(h.min, midpoint));
    }
  }
  return h.max;
}

/** The recorded values in at most `size` ranges, each the same factor wide. */
export function distribution({ buckets, count, max }: Histogram, size = 10) {
  if (!count) return [];
  const first = buckets.findIndex(n => n > 0);
  const last = buckets.reduce((found, n, i) => n > 0 ? i : found, first);
  const step = Math.ceil((last - first + 1) / size);
  return Array.from({ length: Math.ceil((last - first + 1) / step) }, (_, i) => {
    const start = first + i * step;
    const end = start + step - 1;
    return {
      upToMs: end >= last ? max : GROWTH ** end,
      count: buckets.subarray(start, end + 1).reduce((sum, n) => sum + n, 0),
    };
  });
}

export function summarize(h: Histogram): LatencySummary | null {
  if (!h.count) return null;
  return {
    min: h.min, mean: h.sum / h.count, max: h.max,
    p50: quantile(h, .5) ?? h.min, p90: quantile(h, .9) ?? h.min,
    p95: quantile(h, .95) ?? h.min, p99: quantile(h, .99) ?? h.min,
  };
}
