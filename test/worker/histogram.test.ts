import { expect, it } from "vitest";
import { iterationsWithin, share, stageAt } from "../../src/worker/iteration";
import { add, endpointOf, stats } from "../../src/worker/stats";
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
  // Values beyond the last bucket are not reported as shorter than they were.
  expect(quantile(h, 0.99)).toBe(90_000);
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

it("splits a ramp between runners without losing an iteration", () => {
  const stages = [{ rate: 0, rampTo: 100, durationMs: 10_000 }, { rate: 100, durationMs: 1_000 }, { rate: 100, rampTo: 20, durationMs: 10_000 }];
  expect([5_000, 10_000, 11_000, 21_000, 30_000].map((ms) => iterationsWithin(ms, stages))).toEqual([125, 500, 600, 1200, 1200]);
  for (let ms = 70; ms <= 21_000; ms += 70) {
    const parts = [0, 1, 2].map((i) => iterationsWithin(ms, share(stages, 3), i / 3));
    expect(parts.reduce((sum, n) => sum + n, 0)).toBe(iterationsWithin(ms, stages));
  }
});

it("counts the endpoints beyond the limit together", () => {
  const s = stats();
  for (let i = 0; i < 60; i++) endpointOf(s, `GET /${i}`).requests++;
  const both = stats();
  add(both, s);
  add(both, s);
  expect(Object.keys(both.endpoints)).toHaveLength(51);
  expect(both.endpoints["other endpoints"]?.requests).toBe(20);
});

it("finds the stage of a moment", () => {
  const stages = [{ rate: 1, durationMs: 1_000 }, { rate: 2, durationMs: 2_000 }];
  expect([0, 999, 1_000, 2_999, 3_000].map((ms) => stageAt(ms, stages))).toEqual([0, 0, 1, 1, 1]);
  expect(stageAt(500, stages.slice(0, 1))).toBeUndefined();
});
