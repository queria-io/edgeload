import type { Finished } from "../protocol";
import { loadText } from "../worker/options";

/** A finished run, as it is saved. */
export interface Result extends Finished {
  /** What was tested. Runs with the same title are listed together. */
  title: string;
  note: string;
  /** Shared by the runs of one command, if it ran several scenarios. */
  sequence: string | null;
}

const settings = ({ status: { options, regions } }: Result) =>
  JSON.stringify([loadText(options), regions.map(({ region }) => region)]);

/** The latest run before this one with the same settings. `runs` are the runs of the same test, newest first. */
export const previousRun = (result: Result, runs: Result[]) =>
  runs.find((other) => other.status.startedAt < result.status.startedAt && settings(other) === settings(result)) ?? null;
