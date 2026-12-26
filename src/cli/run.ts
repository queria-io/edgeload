import { setTimeout as delay } from "node:timers/promises";
import type { RunStatus, StartRunRequest, Totals } from "../protocol";
import { readCredentials } from "./project";

const progress = ({ elapsedMs, total }: RunStatus) => {
  const errors = Object.values(total.errors).reduce((sum, count) => sum + count, 0);
  const rate = total.requests ? (100 * errors) / total.requests : 0;
  return `${(elapsedMs / 1000).toFixed(1)}s  ${total.requests} requests  ${total.achievedRps.toFixed(1)} rps  ${rate.toFixed(2)}% errors  p95=${total.latencyMs?.p95.toFixed(1) ?? "n/a"} ms`;
};

function summaryLine(label: string, total: Totals) {
  const latency = total.latencyMs;
  const timings = latency
    ? (["min", "mean", "p50", "p90", "p95", "p99", "max"] as const)
        .map((key) => `${key}=${latency[key].toFixed(1)} ms`).join("  ")
    : "latency=n/a";
  const errors = Object.entries(total.errors).sort().map(([kind, count]) => `${kind}=${count}`).join(", ");
  return `${label}  ${total.requests} requests  ${total.achievedRps.toFixed(1)} rps  ${timings}  errors: ${errors || "none"}  dropped iterations: ${total.droppedIterations}`;
}

export function formatSummary(status: RunStatus) {
  return [
    ...status.regions.map((region) => summaryLine(region.region, region)),
    summaryLine("total", status.total),
    `Run ${status.state}${status.reason ? `: ${status.reason}` : ""}`,
  ].join("\n");
}

const isFinal = ({ state }: RunStatus) => state === "done" || state === "aborted" || state === "stopped";

class HttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function errorDetail(response: Response) {
  try {
    const { error } = await response.json();
    return typeof error === "string" ? `: ${error}` : "";
  } catch { return ""; }
}

const MAX_POLL_FAILURES = 5;

export async function run(dir: string, request: StartRunRequest, json: boolean) {
  const { url, token } = await readCredentials(dir);
  if (!url || !token) throw new Error("Nothing is deployed yet. Run edgeload deploy first");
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

  const interrupt = new AbortController();
  const onInterrupt = () => interrupt.abort();
  process.on("SIGINT", onInterrupt);
  const live = !json && process.stderr.isTTY;
  let status: RunStatus;
  try {
    status = await call("POST", "/runs", request);
    const path = `/runs/${encodeURIComponent(status.id)}`;
    let stopSent = false;
    let failures = 0;
    while (!isFinal(status)) {
      if (live) process.stderr.write(`\r\x1b[K${progress(status)}`);
      await delay(2000, undefined, { signal: stopSent ? undefined : interrupt.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
      const stop: boolean = interrupt.signal.aborted && !stopSent;
      try {
        status = await call(stop ? "DELETE" : "GET", path);
        failures = 0;
        stopSent ||= stop;
      } catch (error) {
        // The run goes on in the Worker, so a failed poll alone does not end it here.
        const rejected = error instanceof HttpError && error.status < 500;
        if (rejected || ++failures >= MAX_POLL_FAILURES) throw error;
        if (stop) await delay(1000);
      }
    }
  } finally {
    if (live) process.stderr.write("\r\x1b[K");
    process.off("SIGINT", onInterrupt);
  }
  console.log(json ? JSON.stringify(status) : formatSummary(status));
  return status.state === "done" ? 0 : 1;
}
