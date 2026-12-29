import { homedir } from "node:os";
import { relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_IN_FLIGHT as ON_CLOUDFLARE, type Finished, type Point, type RunStatus, type StartRunRequest } from "../protocol";
import { MAX_IN_FLIGHT as ON_LAMBDA } from "../lambda/protocol";
import { isAws, loadText, validate } from "../worker/options";
import { failure } from "../outcome";
import type { Project } from "./project";
import { toRecord, type RunRecord } from "./record";
import { appendRun, format, readRuns, writeOwnReports, writeReport, type Format } from "./report";
import type { Send } from "./send";
import { color, comparison, painter, results, screen, type Ended } from "./screen";

export function formatSummary(status: RunStatus, title: string) {
  const advice = droppedAdvice(status);
  return [
    title,
    "",
    ...results(status),
    "",
    ...(advice ? [advice] : []),
    ...(status.total.restarts ? [`Runners restarted ${status.total.restarts} times. Each time, the results of up to 2 seconds are missing.`] : []),
    `Run ${status.state}${status.reason ? `: ${status.reason}` : ""} after ${(status.elapsedMs / 1000).toFixed(1)}s`,
  ].join("\n");
}

const twoDigits = (value: number) => Number(value.toPrecision(2));

/** What to change when runners were too busy to start some iterations. */
export function droppedAdvice({ options, regions, total }: RunStatus) {
  if (!total.droppedIterations) return;
  if (regions.every(({ region }) => region === "local")) {
    return `${total.droppedIterations} iterations were skipped because this computer was busy or had too many open requests. Try a lower --rate, or --on cloudflare or --on lambda.`;
  }
  const start = `${total.droppedIterations} iterations were skipped because the runners were busy or late.`;
  const runners = regions.reduce((sum, region) => sum + region.runners, 0);
  const current = validate(options).maxRate / runners;
  // An iteration holds one of the runner's slots while its requests wait, one after another.
  const iterationSeconds = total.latencyMs && total.iterations
    ? (total.latencyMs.p95 / 1000) * Math.max(1, total.requests / total.iterations) : 0;
  const suggested = iterationSeconds ? twoDigits(0.8 * (regions.some(({ region }) => isAws(region)) ? ON_LAMBDA : ON_CLOUDFLARE) / iterationSeconds) : Infinity;
  return suggested < current
    ? `${start} Try --rate-per-runner ${suggested} (now ${twoDigits(current)}), so that more runners share the rate.`
    : `${start} Try a lower --rate or more regions.`;
}

const isFinal = ({ state }: RunStatus) => state === "done" || state === "aborted" || state === "stopped";

/** The run did not start because of its options. */
export class Rejected extends Error {}

export interface Run {
  /** At the start. */
  status: RunStatus;
  pollMs: number;
  /** Nothing when the status could not be read this time. */
  poll(stop: boolean): Promise<RunStatus | undefined>;
  /** Once the run has ended. */
  series(): Promise<Point[]>;
}

/** Starts a run. The requests come from this computer, from Cloudflare or from Lambda. */
export type Sender = (request: StartRunRequest, interrupt: AbortSignal) => Promise<Run>;

/** A scenario to run, with what the report says about it. */
export interface Planned extends StartRunRequest {
  /** Shown instead of the name of the scenario. */
  title?: string;
  note?: string;
  labels?: Record<string, string>;
  /** Shown after the load, such as how to change it. */
  hint?: string;
}

const home = (path: string) => path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path;

/** The path from the current directory, unless the file is outside it. */
const shown = (path: string) => {
  const near = relative(process.cwd(), path);
  return near.startsWith("..") ? home(path) : near;
};

export interface Output {
  /** Prints only the results to the standard output, in this format. */
  format?: Format;
  /** Skips the other scenarios after a failure. */
  failFast?: boolean;
  /** A result that could not be sent does not change the exit code. */
  send?: Send;
  /** How long to wait between two scenarios. */
  pauseMs?: number;
}

/** Runs the scenarios one after another. A failed one does not keep the others from running, unless `failFast` is set; Ctrl+C does. */
export async function runAll(send: Sender, { dir, name, setup, reports }: Pick<Project, "dir" | "name" | "setup" | "reports">, planned: Planned[], { format: type, failFast, send: share, pauseMs = 0 }: Output = {}) {
  const several = planned.length > 1;
  // Standard output is left to the results.
  const print = type ? console.error : console.log;
  const batch = new Date().toISOString();
  const ended: Ended[] = [];
  const records: RunRecord[] = [];
  const unsaved = (error: unknown) => console.error(`Could not save the result: ${error instanceof Error ? error.message : error}`);
  let code = 0;
  for (const [i, { title: given, note = "", labels = {}, hint, ...request }] of planned.entries()) {
    const title = given ?? request.scenario;
    if (i && pauseMs && !await paused(pauseMs)) break;
    if (several) console.error(`${i ? "\n" : ""}Scenario ${i + 1} of ${planned.length}: ${title}`);
    try {
      const { finished, interrupted } = await run(send, { ...request, values: await setup?.(process.env) }, title, print, hint);
      const { status } = finished;
      const record = toRecord({ name, scenario: title, note, labels, batch }, finished);
      records.push(record);
      await appendRun(dir, record).catch(unsaved);
      if (type === "json") console.log(format(type, [record], []));
      ended.push({ title, result: record.result, status });
      if (record.result !== "ok") code = Math.max(code, 1);
      if (interrupted || status.state === "stopped" || (failFast && code)) break;
    } catch (error) {
      if (!several) throw error;
      console.error(error instanceof Error ? error.message : String(error));
      ended.push({ title, result: "error" });
      code = 2;
      // A failed setup would fail again. After any other error the run may still be going on, and the next one would add to its load.
      if (failFast || !(error instanceof Rejected)) break;
    }
  }
  /** The scenarios without a record, so that what is sent does not look complete. */
  const missing: string[] = [];
  if (several) {
    const skipped = planned.slice(ended.length).map(({ title, scenario }) => ({ title: title ?? scenario, result: "not run" }));
    if (skipped.length) code = Math.max(code, 1);
    missing.push(...[...ended.filter(({ status }) => !status), ...skipped].map(({ title, result }) => `${title}: ${result}`));
    print(["", ...comparison([...ended, ...skipped]), "(response times in ms)"].join("\n"));
  }
  if (!records.length) return code;
  // Without the earlier runs, there is still the result of this one.
  const saved = await readRuns(dir, name).catch(unsaved);
  if (type === "md" || type === "csv") console.log(format(type, records, saved ?? records));
  const path = saved && await writeReport(dir, name, saved).catch(unsaved);
  if (path) print(`\nReport: ${shown(path)} (data: runs.jsonl)`);
  const own = saved && reports ? await writeOwnReports(dir, name, reports, saved).catch((error: unknown) => {
    console.error(`Could not write the reports of your config: ${error instanceof Error ? error.message : error}`);
  }) : undefined;
  for (const written of own ?? []) print(`Report: ${shown(written)}`);
  for (const failed of await share?.(records, saved ?? records, missing) ?? []) console.error(failed);
  return code;
}

/** Waits between two scenarios. False after Ctrl+C, which skips the rest. */
async function paused(ms: number) {
  console.error(`\nWaiting ${loadDuration(ms)} before the next scenario`);
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.once("SIGINT", onInterrupt);
  try {
    await delay(ms, undefined, { signal: interrupt.signal });
    return true;
  } catch {
    return false;
  } finally {
    process.off("SIGINT", onInterrupt);
  }
}

const loadDuration = (ms: number) => ms % 60_000 ? `${ms / 1000}s` : `${ms / 60_000}m`;

async function run(send: Sender, request: StartRunRequest, title: string, print: (text: string) => void, hint = ""): Promise<{ finished: Finished; interrupted: boolean }> {
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.on("SIGINT", onInterrupt);
  const live = process.stderr.isTTY;
  const { draw, clear } = painter(process.stderr);
  const rates: number[] = [];
  let status: RunStatus;
  let started: Run;
  try {
    started = await send(request, interrupt.signal);
    ({ status } = started);
    // The load is otherwise nowhere on the screen, and a URL alone has a default one.
    console.error(`Load: ${loadText(status.options)}${hint}`);
    let stopSent = false;
    while (!isFinal(status)) {
      if (live) draw(screen(status, title, validate(status.options).durationMs, rates));
      await delay(started.pollMs, undefined, { signal: stopSent ? undefined : interrupt.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
      const stop: boolean = interrupt.signal.aborted && !stopSent;
      const next: RunStatus | undefined = await started.poll(stop);
      if (!next) continue;
      const seconds = (next.elapsedMs - status.elapsedMs) / 1000;
      if (seconds > 0) rates.push(Math.max(0, next.total.requests - status.total.requests) / seconds);
      status = next;
      stopSent ||= stop;
    }
  } finally {
    if (live) clear();
    process.off("SIGINT", onInterrupt);
  }
  print(formatSummary(status, title).split("\n").map((line) => color(line, process.stdout)).join("\n"));
  const failed = failure(status);
  if (failed) console.error(failed);
  const series = await started.series().catch((error) => {
    console.error(`Could not read the course of the test: ${error instanceof Error ? error.message : error}`);
    return [];
  });
  return { finished: { status, series }, interrupted: interrupt.signal.aborted };
}
