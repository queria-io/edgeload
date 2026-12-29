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

/** The results of the last `count` runs. */
export function lastBatches(runs: RunRecord[], count: number) {
  const kept = new Set([...new Set(runs.map(({ runId }) => runId))].slice(-count));
  return runs.filter(({ runId }) => kept.has(runId));
}

/** The ID of a run, from the time it started: "20261229T013000", in UTC. */
export const toRunId = (startedAt: string) => startedAt.replace(/[-:]/g, "").slice(0, 15);

/** The results of the run with this ID. */
export const ofBatch = (runs: RunRecord[], id: string) => runs.filter(({ runId }) => runId === id);

/** The runs that have all these labels. */
export const withLabels = (runs: RunRecord[], labels: Record<string, string>) =>
  runs.filter((run) => Object.entries(labels).every(([key, value]) => run.labels[key] === value));
