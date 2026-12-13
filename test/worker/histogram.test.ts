import { expect, it } from "vitest";
import { histogram, merge, quantile, record, summarize } from "../../src/worker/histogram";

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
