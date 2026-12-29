import { errorRate, failure, outcome } from "../outcome";
import type { Finished, RunStatus, Totals } from "../protocol";
import { loadText } from "../worker/options";

/** What the user says about a run. */
export interface About {
  /** The name of the test. Its runs are kept together. */
  name: string;
  /** The name of the scenario, or the URL. */
  scenario: string;
  note: string;
  labels: Record<string, string>;
  /** When the command started, the same for all its scenarios. */
  batch: string;
}

/** A finished run: one line of runs.jsonl. Other tools read it, so fields are only added, never renamed. */
export interface RunRecord extends About, Totals, Pick<RunStatus, "id" | "options" | "elapsedMs" | "distribution" | "regions" | "endpoints">, Partial<Pick<RunStatus, "stages">>, Pick<Finished, "series"> {
  startedAt: string;
  endedAt: string;
  result: string;
  /** Why it did not end well. */
  reason?: string;
  /** Such as "10/s to 200/s over 30s, then 200/s for 2m". */
  load: string;
  /** Failed requests / requests (0..1). */
  errorRate: number;
}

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
