import { setTimeout as delay } from "node:timers/promises";
import type { StartRunRequest } from "../protocol";
import { readCredentials } from "./project";
import { Rejected, type Sender } from "./run";

class HttpError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function errorDetail(response: Response) {
  try {
    if (response.status === 401) return ". The Worker has a different token, for example from a deploy on another computer. Run edgeload deploy --on cloudflare";
    const { error } = await response.json();
    return typeof error === "string" ? `: ${error}` : "";
  } catch { return ""; }
}

const MAX_POLL_FAILURES = 10;
/** How long a new version may take to reach every region. */
const START_TIMEOUT_MS = 120_000;

/** What answers while a new version is on its way: nothing, the previous one, or this one without some regions. */
const isSpreading = (error: unknown) => !(error instanceof Rejected) && (!(error instanceof HttpError) || error.status === 404 || error.status >= 500);

/** Sends the requests from the Worker that is deployed. */
export const cloud = (dir: string): Sender => async (request, signal) => {
  const { url, token, deployed } = await readCredentials(dir);
  if (!url || !token || !deployed) throw new Error("Nothing is deployed yet. Run edgeload deploy --on cloudflare first");
  async function call(method: string, path: string, body?: StartRunRequest) {
    const response = await fetch(new URL(path, url), {
      method, redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    if (response.ok) return response.json();
    const message = `${method} ${path} returned HTTP ${response.status}${await errorDetail(response)}`;
    throw response.status === 400 ? new Rejected(message) : new HttpError(message, response.status);
  }

  async function start() {
    const until = Date.now() + START_TIMEOUT_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        return await call("POST", `/deploys/${deployed}/runs`, request);
      } catch (error) {
        // Without an answer, the run may have started.
        if (!(error instanceof HttpError) || !isSpreading(error) || Date.now() >= until) throw error;
        if (!attempt) console.error("Waiting for every region to have the new version");
      }
      await delay(1000, undefined, { signal }).catch(() => { throw new Error("Stopped before the test started"); });
    }
  }

  const status = await start();
  const path = `/runs/${encodeURIComponent(status.id)}`;
  let failures = 0;
  return {
    status,
    pollMs: 1000,
    async poll(stop) {
      try {
        const next = await call(stop ? "DELETE" : "GET", path);
        failures = 0;
        return next;
      } catch (error) {
        // The run goes on in the Worker, so a failed poll alone does not end it here.
        if (!isSpreading(error) || ++failures >= MAX_POLL_FAILURES) throw error;
        if (stop) await delay(1000);
      }
    },
    series: async () => (await call("GET", `${path}/result`)).series,
  };
};
