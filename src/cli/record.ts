import { errorRate, failure, outcome } from "../outcome";
import type { About, Finished, Run } from "../protocol";
import { loadText } from "../worker/options";

export type { About };
/** A finished run: one line of runs.jsonl. */
export type RunRecord = Run;

export function toRecord(about: About, { status, series }: Finished): RunRecord {
  const { id, startedAt, elapsedMs, options, total, distribution, regions, endpoints, stages } = status;
  return {
    ...about, id, startedAt: new Date(startedAt).toISOString(), endedAt: new Date(startedAt + elapsedMs).toISOString(),
    result: outcome(status), reason: failure(status) ?? status.reason, load: loadText(options), options,
    elapsedMs, errorRate: errorRate(total), ...total, distribution, regions, endpoints, stages, series,
  };
}

/** The endpoints to compare. Runs of earlier versions have none. */
export function endpointsOf({ endpoints = [] }: Partial<RunRecord>) {
  return endpoints.length > 1 ? endpoints : [];
}

const settings = ({ scenario, load, regions }: RunRecord) => JSON.stringify([scenario, load, regions.map(({ region }) => region)]);

/** Earlier runs to compare with. One alone may have been slow or fast by chance. */
export const EARLIER = 5;

/** The latest runs before this one with the same scenario, load and regions. Stopped runs do not count. `runs` are oldest first. */
export const earlierRuns = (run: RunRecord, runs: RunRecord[]) =>
  runs.filter((other) => other.startedAt < run.startedAt && ["ok", "failed"].includes(other.result) && settings(other) === settings(run)).slice(-EARLIER);

/** The runs of the last `count` commands. */
export function lastBatches(runs: RunRecord[], count: number) {
  const kept = new Set([...new Set(runs.map(({ batch }) => batch))].slice(-count));
  return runs.filter(({ batch }) => kept.has(batch));
}
