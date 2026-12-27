import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sequenceMarkdown, markdown } from "./markdown";
import { html, sequenceHtml, type Compared } from "./page";
import { previousRun, type Result } from "./result";

/** Runs listed in a report at most. */
const LISTED = 100;

/** A file name that sorts by time, without the extension. */
export const fileName = (at: number, name: string) =>
  `${new Date(at).toISOString().slice(0, 19).replaceAll(":", "-")}Z-${name.replace(/[^\w.-]+/g, "-")}`;

async function readResult(file: string): Promise<Result | undefined> {
  try {
    const result = JSON.parse(await readFile(file, "utf8"));
    return result?.status?.id && result.status.total && Array.isArray(result.series) ? result : undefined;
  } catch { return; }
}

/** Saves a run as data (.json) and as a report for people (.html) and for AI (.md). Returns the path without the extension. */
export async function saveRun(dir: string, scenario: string, result: Result) {
  const results = join(dir, "results");
  const name = fileName(result.status.startedAt, scenario);
  await mkdir(results, { recursive: true });
  await writeFile(join(results, `${name}.json`), `${JSON.stringify(result, null, 2)}\n`);

  const suffix = `${fileName(0, scenario).slice(fileName(0, "").length)}.json`;
  const files = (await readdir(results)).filter((file) => file.slice(fileName(0, "").length) === suffix).sort().reverse().slice(0, LISTED);
  const read = await Promise.all(files.map(async (file) => ({ file: file.slice(0, -".json".length), run: await readResult(join(results, file)) })));
  const same = read.flatMap(({ file, run }) => run?.title === result.title ? [{ file, run }] : []);
  const names = new Map(same.map(({ file, run }) => [run.status.id, file]));
  const runs = same.map(({ run }) => run);
  const compared: Compared = { result, previous: previousRun(result, runs) };
  await write(join(results, name), [html, markdown], { ...compared, runs }, (id) => names.get(id) ?? id);
  return { path: join(results, name), compared, name };
}

/** Saves the report of the scenarios of one command. */
export async function saveSequence(dir: string, sequence: string, runs: { compared: Compared; name: string }[]) {
  const names = new Map(runs.map(({ compared, name }) => [compared.result.status.id, name]));
  const path = join(dir, "results", sequence);
  await write(path, [sequenceHtml, sequenceMarkdown], runs.map(({ compared }) => compared), (id) => names.get(id) ?? id);
  return path;
}

type Render<T> = (content: T, file: (id: string) => string) => string;

const write = <T>(path: string, [page, text]: [Render<T>, Render<T>], content: T, file: (id: string) => string) =>
  Promise.all([writeFile(`${path}.html`, page(content, file)), writeFile(`${path}.md`, text(content, file))]);
