// The contract between the edgeload CLI and the Lambda function. The CLI invokes it with the credentials of
// the user, so the function has no address of its own.
import type { Values } from "../config";
import type { Stage } from "../worker/iteration";
import type { Stats } from "../worker/stats";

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
export type Wire = Omit<Stats, "latency"> & { latency: Omit<Stats["latency"], "buckets" | "min"> & { buckets: number[]; min: number | null } };

export const toWire = ({ latency, ...rest }: Stats): Wire =>
  ({ ...rest, latency: { ...latency, buckets: [...latency.buckets], min: latency.count ? latency.min : null } });

export const fromWire = ({ latency, ...rest }: Wire): Stats =>
  ({ ...rest, latency: { ...latency, buckets: Uint32Array.from(latency.buckets), min: latency.min ?? Infinity } });
