import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_IN_FLIGHT, type RunStatus, type StartRunRequest } from "../protocol";
import { validate } from "../worker/options";
import { failure, outcome } from "../outcome";
import { readCredentials, type Project } from "./project";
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

/** The Worker did not start the run because of its options. */
const isRejected = (error: unknown) => error instanceof HttpError && error.status === 400;

class HttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function errorDetail(response: Response) {
  try {
    if (response.status === 401) return ". The Worker has a different token, for example from a deploy on another computer. Run edgeload deploy";
    const { error } = await response.json();
    return typeof error === "string" ? `: ${error}` : "";
  } catch { return ""; }
}

const MAX_POLL_FAILURES = 10;
/** How long a new version may take to reach every region. */
const START_TIMEOUT_MS = 120_000;

/** What answers while a new version is on its way: nothing, the previous one, or this one without some regions. */
const isSpreading = (error: unknown) => error instanceof HttpError && (error.status === 404 || error.status >= 500);

const home = (path: string) => path.startsWith(homedir() + sep) ? `~${path.slice(homedir().length)}` : path;

/** The path from the current directory, unless the file is outside it. */
const shown = (path: string) => {
  const near = relative(process.cwd(), path);
  return near.startsWith("..") ? home(path) : near;
};

/** Runs the scenarios one after another. A failed one does not keep the others from running; Ctrl+C does. */
export async function runAll({ dir, setup }: Pick<Project, "dir" | "setup">, requests: StartRunRequest[], json: boolean) {
  const sequence = requests.length > 1 ? randomUUID() : undefined;
  const ended: Ended[] = [];
  let page: URL | undefined;
  let code = 0;
  for (const [i, request] of requests.entries()) {
    const title = request.title ?? request.scenario;
    if (sequence) console.error(`${i ? "\n" : ""}Scenario ${i + 1} of ${requests.length}: ${title}`);
    try {
      const { status, api, interrupted } = await run(dir, { ...request, sequence, values: await setup?.(process.env) }, json);
      page = new URL(`/r/${sequence ?? status.id}`, api);
      await save(dir, request.scenario, status, api).catch((error) => {
        console.error(`Could not save the result: ${error instanceof Error ? error.message : error}`);
      });
      const result = outcome(status);
      ended.push({ title, result, status });
      if (result !== "ok") code = Math.max(code, 1);
      if (interrupted || status.state === "stopped") break;
    } catch (error) {
      if (!sequence) throw error;
      console.error(error instanceof Error ? error.message : String(error));
      ended.push({ title, result: "error" });
      code = 2;
      // A failed setup would fail again. After any other error the run may still be going on, and the next one would add to its load.
      if (!isRejected(error)) break;
    }
  }
  if (sequence) {
    const skipped = requests.slice(ended.length).map(({ title, scenario }) => ({ title: title ?? scenario, result: "not run" }));
    if (skipped.length) code = Math.max(code, 1);
    // Standard output is left to the JSON.
    (json ? console.error : console.log)(["", ...comparison([...ended, ...skipped]), "(response times in ms)"].join("\n"));
  }
  if (page) (json ? console.error : console.log)(`${sequence ? "\n" : ""}Results: ${page}`);
  return code;
}

/** Keeps the result as a file, so that it outlives the Worker. */
async function save(dir: string, scenario: string, { id, startedAt }: RunStatus, api: URL) {
  const response = await fetch(new URL(`/r/${id}.json`, api), { redirect: "error", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`the Worker returned HTTP ${response.status}`);
  const result = JSON.stringify(await response.json(), null, 2);
  const time = new Date(startedAt).toISOString().slice(0, 19).replaceAll(":", "-");
  await mkdir(join(dir, "results"), { recursive: true });
  const file = join(dir, "results", `${time}Z-${scenario.replace(/[^\w.-]+/g, "-")}.json`);
  await writeFile(file, `${result}\n`);
  console.error(`Saved ${shown(file)}`);
}

async function run(dir: string, request: StartRunRequest, json: boolean) {
  const { url, token, deployed } = await readCredentials(dir);
  if (!url || !token || !deployed) throw new Error("Nothing is deployed yet. Run edgeload deploy first");
  const api = new URL(url);
  async function call(method: string, path: string, body?: StartRunRequest): Promise<RunStatus> {
    const response = await fetch(new URL(path, api), {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new HttpError(`${method} ${path} returned HTTP ${response.status}${await errorDetail(response)}`, response.status);
    return response.json();
  }

  async function start() {
    const until = Date.now() + START_TIMEOUT_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        return await call("POST", `/deploys/${deployed}/runs`, request);
      } catch (error) {
        if (!isSpreading(error) || Date.now() >= until) throw error;
        if (!attempt) console.error("Waiting for every region to have the new version");
      }
      await delay(1000, undefined, { signal: interrupt.signal }).catch(() => { throw new Error("Stopped before the test started"); });
    }
  }

  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.on("SIGINT", onInterrupt);
  const live = !json && process.stderr.isTTY;
  const title = request.title ?? request.scenario;
  const { draw, clear } = painter(process.stderr);
  const rates: number[] = [];
  let status: RunStatus;
  try {
    status = await start();
    const path = `/runs/${encodeURIComponent(status.id)}`;
    let stopSent = false;
    let failures = 0;
    while (!isFinal(status)) {
      if (live) draw(screen(status, title, validate(status.options).durationMs, rates));
      await delay(live ? 1000 : 2000, undefined, { signal: stopSent ? undefined : interrupt.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
      const stop: boolean = interrupt.signal.aborted && !stopSent;
      try {
        const previous: RunStatus = status;
        status = await call(stop ? "DELETE" : "GET", path);
        const seconds = (status.elapsedMs - previous.elapsedMs) / 1000;
        if (seconds > 0) rates.push(Math.max(0, status.total.requests - previous.total.requests) / seconds);
        failures = 0;
        stopSent ||= stop;
      } catch (error) {
        // The run goes on in the Worker, so a failed poll alone does not end it here.
        const rejected = error instanceof HttpError && !isSpreading(error);
        if (rejected || ++failures >= MAX_POLL_FAILURES) throw error;
        if (stop) await delay(1000);
      }
    }
  } finally {
    if (live) clear();
    process.off("SIGINT", onInterrupt);
  }
  console.log(json ? JSON.stringify(status) : formatSummary(status, title).split("\n").map((line) => color(line, process.stdout)).join("\n"));
  const failed = failure(status);
  if (failed) console.error(failed);
  return { status, api, interrupted: interrupt.signal.aborted };
}
