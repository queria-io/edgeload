// The contract between the edgeload CLI and the Lambda function. The CLI invokes it with the credentials of
// the user, so the function has no address of its own.
import type { Values } from "../config";
import type { Stage } from "../worker/iteration";
import type { Histogram } from "../worker/histogram";
import type { Endpoint, Stats } from "../worker/stats";

/** Requests a runner has in flight at most. A function can open 1,024 files, and each connection is one. */
export const MAX_IN_FLIGHT = 500;

/** One runner for a part of the test. */
export interface Slice {
  scenario: string;
  values: Values;
  stages: Stage[];
  phase: number;
  /** By the clock of the function. */
  startedAt: number;
  fromMs: number;
  toMs: number;
  /** Length of the whole test. No request starts after it. */
  durationMs: number;
  timeoutMs: number;
}

/** Without a slice, the function only answers with its version and its clock, after `holdMs`. */
export type Invocation = { slice?: Slice; holdMs?: number };

export interface Ready { deployed: string; now: number }

/** JSON has no typed arrays and no Infinity. */
type WireHistogram = Omit<Histogram, "buckets" | "min"> & { buckets: number[]; min: number | null };
type WireEndpoint = Omit<Endpoint, "latency"> & { latency: WireHistogram };
export type Wire = Omit<Stats, "latency" | "endpoints"> & { latency: WireHistogram; endpoints: Record<string, WireEndpoint> };

const toLatency = (latency: Histogram): WireHistogram => ({ ...latency, buckets: [...latency.buckets], min: latency.count ? latency.min : null });
const fromLatency = (latency: WireHistogram): Histogram => ({ ...latency, buckets: Uint32Array.from(latency.buckets), min: latency.min ?? Infinity });

const mapValues = <T, U>(values: Record<string, T>, map: (value: T) => U) =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, map(value)]));

export const toWire = ({ latency, endpoints, ...rest }: Stats): Wire =>
  ({ ...rest, latency: toLatency(latency), endpoints: mapValues(endpoints, (one) => ({ ...one, latency: toLatency(one.latency) })) });

export const fromWire = ({ latency, endpoints, ...rest }: Wire): Stats =>
  ({ ...rest, latency: fromLatency(latency), endpoints: mapValues(endpoints, (one) => ({ ...one, latency: fromLatency(one.latency) })) });
