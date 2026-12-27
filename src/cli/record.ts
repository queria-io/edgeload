import { errorRate, failure, outcome } from "../outcome";
import type { About, Finished, RunRecord } from "../protocol";
import { loadText } from "../worker/options";

export type { RunRecord };

export function toRecord(about: About, { status, series }: Finished): RunRecord {
  const { id, startedAt, elapsedMs, options, total, distribution, regions, endpoints } = status;
  return {
    ...about, id, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(startedAt + elapsedMs).toISOString(),
    result: outcome(status), reason: failure(status) ?? status.reason, load: loadText(options), options,
    elapsedMs, errorRate: errorRate(total), ...total, distribution, regions, endpoints, series,
  };
}

/** The endpoints to compare. Runs of earlier versions have none. */
export function endpointsOf({ endpoints = [] }: Partial<RunRecord>) {
  return endpoints.length > 1 ? endpoints : [];
}

const settings = ({ scenario, load, regions }: RunRecord) => JSON.stringify([scenario, load, regions.map(({ region }) => region)]);

/** The latest run before this one with the same scenario, load and regions. `runs` are oldest first. */
export const previousRun = (run: RunRecord, runs: RunRecord[]) =>
  runs.filter((other) => other.startedAt < run.startedAt && settings(other) === settings(run)).at(-1);

/** The runs of the last `count` commands. */
export function lastBatches(runs: RunRecord[], count: number) {
  const kept = new Set([...new Set(runs.map(({ batch }) => batch))].slice(-count));
  return runs.filter(({ batch }) => kept.has(batch));
}
