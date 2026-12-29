import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { csv } from "./csv";
import { markdown } from "./markdown";
import { readOptional } from "./project";
import { table } from "../config";
import { batchId, type RunRecord } from "./record";
import { writeReports, type Reports } from "./reports";

export type Format = "md" | "csv" | "json";

/** The runs `shown` as text. `runs` are all runs of the test, to compare with earlier ones. */
export const format = (type: Format, shown: RunRecord[], runs: RunRecord[]) =>
  type === "md" ? markdown(shown, runs) : type === "csv" ? csv(shown) : shown.map((run) => JSON.stringify(run)).join("\n");

/** One line for each run, to choose a command by its ID. */
export const list = (runs: RunRecord[]) => table(runs, {
  ID: ({ batch }) => batchId(batch),
  "Started (UTC)": ({ startedAt }) => startedAt.slice(0, 16).replace("T", " "),
  Scenario: ({ scenario }) => scenario,
  Load: ({ load }) => load,
  "p95 (ms)": ({ latencyMs }) => (latencyMs ? Math.round(latencyMs.p95) : ""),
  Result: ({ result }) => result,
  Note: ({ note }) => note,
  Labels: ({ labels }) => Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(" "),
});

const folder = (dir: string, name: string) => join(dir, "results", name.replace(/[^\w.-]+/g, "-"));

/** All runs of a test, oldest first. */
export async function readRuns(dir: string, name: string): Promise<RunRecord[]> {
  const path = join(folder(dir, name), "runs.jsonl");
  const lines = (await readOptional(path) ?? "").split("\n");
  return lines.flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      throw new Error(`Line ${i + 1} of ${path} is not valid JSON. Correct or delete the line`);
    }
  });
}

/** Adds a run to the others of the same test. */
export async function appendRun(dir: string, run: RunRecord) {
  await mkdir(folder(dir, run.name), { recursive: true });
  await appendFile(join(folder(dir, run.name), "runs.jsonl"), `${JSON.stringify(run)}\n`);
}

/** Writes the report of all runs and returns its path. */
export async function writeReport(dir: string, name: string, runs: RunRecord[]) {
  const path = join(folder(dir, name), "report.md");
  await writeFile(path, `${markdown(runs, runs)}\n`);
  return path;
}

/** Writes the reports of the config beside it and returns their paths. */
export const writeOwnReports = (dir: string, name: string, reports: Reports, runs: RunRecord[]) => writeReports(reports, folder(dir, name), dir, runs);
