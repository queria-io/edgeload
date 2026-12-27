import type { Point } from "../protocol";
import { quantile, since } from "./histogram";
import type { Stats } from "./stats";

export interface Measured { elapsedMs: number; stats: Stats }

const MAX_POINTS = 60;

/** The time between two points of the series. */
export const seriesInterval = (durationMs: number) => Math.max(2_000, durationMs / MAX_POINTS);

export function point(now: Measured, last: Measured): Point {
  const latency = since(now.stats.latency, last.stats.latency);
  return {
    elapsedMs: now.elapsedMs,
    rps: Math.max(0, now.stats.requests - last.stats.requests) * 1000 / (now.elapsedMs - last.elapsedMs),
    p50: quantile(latency, .5), p95: quantile(latency, .95),
  };
}
