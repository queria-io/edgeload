import { homedir } from "node:os";
import { relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_IN_FLIGHT, type Finished, type RunStatus, type StartRunRequest } from "../protocol";
import { validate } from "../worker/options";
import { failure, outcome } from "../outcome";
import type { Project } from "./project";
import { fileName, saveRun, saveSequence } from "./report";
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
    return `${total.droppedIterations} iterations were skipped because this computer was busy or had too many open requests. Try a lower --rate, or --cloud to send from Cloudflare.`;
  }
  const start = `${total.droppedIterations} iterations were skipped because the runners were busy.`;
  const runners = regions.reduce((sum, region) => sum + region.runners, 0);
  const current = validate(options).maxRate / runners;
  // An iteration holds one of the runner's slots while its requests wait, one after another.
  const iterationSeconds = total.latencyMs && total.iterations
    ? (total.latencyMs.p95 / 1000) * Math.max(1, total.requests / total.iterations) : 0;
  const suggested = iterationSeconds ? twoDigits(0.8 * MAX_IN_FLIGHT / iterationSeconds) : Infinity;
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
  result(): Promise<Finished>;
}

/** Starts a run. The requests come from this computer or from Cloudflare. */
export type Sender = (request: StartRunRequest, interrupt: AbortSignal) => Promise<Run>;

/** A scenario to run, with what the report says about it. */
export interface Planned extends StartRunRequest {
  /** Runs with the same title are compared in the report. */
  title?: string;
  note?: string;
}

const home = (path: string) => path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path;

/** The path from the current directory, unless the file is outside it. */
const shown = (path: string) => {
  const near = relative(process.cwd(), path);
  return near.startsWith("..") ? home(path) : near;
};

/** Runs the scenarios one after another. A failed one does not keep the others from running; Ctrl+C does. */
export async function runAll(send: Sender, { dir, setup }: Pick<Project, "dir" | "setup">, planned: Planned[], json: boolean) {
  const sequence = planned.length > 1 ? fileName(Date.now(), "all-scenarios") : null;
  const ended: Ended[] = [];
  const saved: Awaited<ReturnType<typeof saveRun>>[] = [];
  const unsaved = (error: unknown) => console.error(`Could not save the result: ${error instanceof Error ? error.message : error}`);
  let code = 0;
  for (const [i, { title: given, note = "", ...request }] of planned.entries()) {
    const title = given ?? request.scenario;
    if (sequence) console.error(`${i ? "\n" : ""}Scenario ${i + 1} of ${planned.length}: ${title}`);
    try {
      const { status, result, interrupted } = await run(send, { ...request, values: await setup?.(process.env) }, title, json);
      await result().then((finished) => saveRun(dir, request.scenario, { title, note, sequence, ...finished }))
        .then((run) => { saved.push(run); }, unsaved);
      const word = outcome(status);
      ended.push({ title, result: word, status });
      if (word !== "ok") code = Math.max(code, 1);
      if (interrupted || status.state === "stopped") break;
    } catch (error) {
      if (!sequence) throw error;
      console.error(error instanceof Error ? error.message : String(error));
      ended.push({ title, result: "error" });
      code = 2;
      // A failed setup would fail again. After any other error the run may still be going on, and the next one would add to its load.
      if (!(error instanceof Rejected)) break;
    }
  }
  // Standard output is left to the JSON.
  const print = json ? console.error : console.log;
  if (sequence) {
    const skipped = planned.slice(ended.length).map(({ title, scenario }) => ({ title: title ?? scenario, result: "not run" }));
    if (skipped.length) code = Math.max(code, 1);
    print(["", ...comparison([...ended, ...skipped]), "(response times in ms)"].join("\n"));
  }
  const path = sequence && saved.length ? await saveSequence(dir, sequence, saved).catch(unsaved) : saved[0]?.path;
  if (path) print(`\nReport: ${shown(path)}.html (for AI: .md${sequence ? "" : ", data: .json"})`);
  return code;
}

async function run(send: Sender, request: StartRunRequest, title: string, json: boolean) {
  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.on("SIGINT", onInterrupt);
  const live = !json && process.stderr.isTTY;
  const { draw, clear } = painter(process.stderr);
  const rates: number[] = [];
  let status: RunStatus;
  let started: Run;
  try {
    started = await send(request, interrupt.signal);
    ({ status } = started);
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
  console.log(json ? JSON.stringify(status) : formatSummary(status, title).split("\n").map((line) => color(line, process.stdout)).join("\n"));
  const failed = failure(status);
  if (failed) console.error(failed);
  return { status, result: started.result, interrupted: interrupt.signal.aborted };
}
