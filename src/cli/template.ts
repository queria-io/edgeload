import { dirname, resolve } from "node:path";
import { build } from "esbuild";
import type { MissingRun, Report, ReportTexts, RunRecord } from "../protocol";
import { BUNDLE } from "./project";
import { lastBatches, previousRun } from "./record";

const KINDS = ["report", "comment", "slack"] as const;

/** What the user's texts get. `runs` are all runs of the test, `shown` those to print or send. */
export const reportData = (shown: RunRecord[], runs: RunRecord[], missing: MissingRun[] = []): Report => ({
  name: shown[0]?.name ?? "",
  latest: lastBatches(shown, 1).map((run) => ({ ...run, previous: previousRun(run, runs) })),
  runs: shown, missing,
});

/** Reads the file or package in `report` of the config. It runs on this computer only, so it may use Node.js. */
export async function loadTexts(from: string, config: string): Promise<ReportTexts> {
  const dir = dirname(config);
  const { outputFiles } = await build({
    ...BUNDLE, conditions: ["node", "import"], platform: "node", write: false, logLevel: "silent",
    stdin: { contents: `export { default } from ${JSON.stringify(from.startsWith(".") ? resolve(dir, from) : from)}`, resolveDir: dir },
  }).catch((error) => { throw new Error(`Could not read report ${from}: ${error instanceof Error ? error.message : error}`); });
  const code = outputFiles.map(({ text }) => text).join("");
  const { default: texts } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  const kinds: string[] = [...KINDS];
  if (typeof texts !== "object" || texts === null || !Object.entries(texts).every(([kind, text]) => kinds.includes(kind) && typeof text === "function")) {
    throw new Error(`Expected ${from} to export functions named ${KINDS.join(", ")} with defineReport`);
  }
  return texts;
}

/** The user's text, or ours when there is none or it fails: the result of a test is not lost to a mistake in it. */
export async function textOf(texts: ReportTexts | undefined, kind: typeof KINDS[number], data: Report, ours: () => string) {
  const theirs = texts?.[kind];
  if (!theirs) return ours();
  try {
    const text: unknown = await theirs(data);
    if (typeof text === "string") return text;
    throw new Error("expected it to return a string");
  } catch (error) {
    console.error(`Could not use ${kind} in your report file, so the default is used: ${error instanceof Error ? error.message : error}`);
    return ours();
  }
}
