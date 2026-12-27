import { expect, it } from "vitest";
import { byTime, distribution, histogram, merge, quantile, record, since, summarize } from "../../src/worker/histogram";

it("merges bucket counts and exact scalar aggregates", () => {
  const a = histogram();
  const b = histogram();
  const all = histogram();
  expect(summarize(a)).toBeNull();
  for (let i = 1; i <= 1000; i++) {
    record(i % 2 ? a : b, i);
    record(all, i);
  }
  merge(a, b);
  expect(a).toEqual(all);
  expect(summarize(a)).toMatchObject({ min: 1, max: 1000, mean: 500.5 });
  expect(byTime(a)).toEqual({ under800ms: 799, from800To1200ms: 201, from1200ms: 0 });
  for (const q of [0.5, 0.9, 0.95, 0.99]) {
    const expected = Math.ceil(q * 1000);
    expect(Math.abs((quantile(a, q) ?? 0) - expected) / expected).toBeLessThan(0.015);
  }
});

it("stores sub-millisecond and overflow values", () => {
  const h = histogram();
  record(h, 0.2);
  record(h, 90_000);
  expect(quantile(h, 0.5)).toBe(0.5);
  expect(h.buckets.at(-1)).toBe(1);
  expect(h.max).toBe(90_000);
});

it("groups the recorded values into a few ranges", () => {
  const h = histogram();
  expect(distribution(h)).toEqual([]);
  record(h, 20);
  expect(distribution(h)).toEqual([{ upToMs: 20, count: 1 }]);
  for (let i = 21; i <= 1000; i++) record(h, i);
  const ranges = distribution(h);
  expect(ranges).toHaveLength(10);
  expect(ranges.at(-1)?.upToMs).toBe(1000);
  expect(ranges.reduce((sum, { count }) => sum + count, 0)).toBe(981);
  // The values below the end of each range are counted up to there, within a bucket.
  let counted = 0;
  for (const { upToMs, count } of ranges) {
    counted += count;
    expect(Math.abs(counted - (upToMs - 19)) / upToMs).toBeLessThan(0.04);
  }
});

it("separates what was recorded after an earlier copy", () => {
  const h = histogram();
  record(h, 10);
  const earlier = structuredClone(h);
  record(h, 100);
  expect(since(h, earlier).count).toBe(1);
  expect(quantile(since(h, earlier), 0.5)).toBeGreaterThan(90);
});
