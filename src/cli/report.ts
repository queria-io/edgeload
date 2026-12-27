import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { csv } from "./csv";
import { markdown } from "./markdown";
import type { ReportTexts } from "../protocol";
import { reportData, textOf } from "./template";
import { readOptional } from "./project";
import type { RunRecord } from "./record";

export type Format = "md" | "csv" | "json";

/** The runs `shown` as text. `runs` are all runs of the test, to compare with earlier ones. */
export const format = async (type: Format, shown: RunRecord[], runs: RunRecord[], texts?: ReportTexts) =>
  type === "md" ? textOf(texts, "report", reportData(shown, runs), () => markdown(shown, runs)) : type === "csv" ? csv(shown) : shown.map((run) => JSON.stringify(run)).join("\n");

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
export async function writeReport(dir: string, name: string, runs: RunRecord[], texts?: ReportTexts) {
  const path = join(folder(dir, name), "report.md");
  await writeFile(path, `${await format("md", runs, runs, texts)}\n`);
  return path;
}
