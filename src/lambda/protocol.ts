// The contract between the edgeload CLI and the Lambda function. The CLI invokes it with the credentials of
// the user, so the function has no address of its own.
import type { Values } from "../config";
import type { Stage } from "../worker/iteration";

/** Requests a runner has in flight at most. A function can open 1,024 files, and each connection is one. */
export const MAX_IN_FLIGHT = 500;

/** One runner for a part of the test. */
export interface Slice {
  scenario: string;
  values: Values;
  stages: Stage[];
  /** Instead of the stages: this many iterations at a time, each starting when the one before has ended. */
  concurrency?: number;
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
