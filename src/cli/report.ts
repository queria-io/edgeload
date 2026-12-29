import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { csv } from "./csv";
import { markdown } from "./markdown";
import { readOptional } from "./project";
import { toRunId, type RunRecord } from "./record";

export type Format = "md" | "csv" | "json";

/** The runs `shown` as text. `runs` are all runs of the test, to compare with earlier ones. */
export const format = (type: Format, shown: RunRecord[], runs: RunRecord[]) =>
  type === "md" ? markdown(shown, runs) : type === "csv" ? csv(shown) : shown.map((run) => JSON.stringify(run)).join("\n");

/** A Markdown table of `rows`. Each column has its heading and what it shows of a row. */
function table<Row>(rows: Row[], columns: Record<string, (row: Row) => unknown>) {
  const line = (cells: unknown[]) => `| ${cells.map((cell) => String(cell ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|")).join(" | ")} |`;
  const names = Object.keys(columns);
  return [line(names), line(names.map(() => "---")), ...rows.map((row) => line(Object.values(columns).map((cell) => cell(row))))].join("\n");
}

/** One line for each run, to choose a command by its ID. */
export const list = (runs: RunRecord[]) => table(runs, {
  ID: ({ runId }) => runId,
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
      const run = JSON.parse(line);
      // Lines of earlier versions have the time the run started in batch.
      return [run.runId === undefined && typeof run.batch === "string" ? { ...run, runId: toRunId(run.batch) } : run];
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

/** Where the runs of a test are kept. */
export const runsPath = (dir: string, name: string) => join(folder(dir, name), "runs.jsonl");
