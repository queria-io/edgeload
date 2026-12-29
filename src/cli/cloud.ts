import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../config";
import type { Ready } from "../protocol";
import { lead, placement, type Ask } from "./lead";
import { optionsFor } from "./local";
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

function rejecting<T>(work: () => T) {
  try { return work(); } catch (error) { throw new Rejected(error instanceof Error ? error.message : String(error)); }
}

/**
 * Sends the requests from the Worker that is deployed. This computer leads the run: it starts the runners, reads
 * what they measured, and ends the run. Without it, the runners stop after a minute.
 */
export const cloud = (dir: string, config: Pick<Config, "scenarios">): Sender => async (request, signal) => {
  const { url, token, deployed } = await readCredentials(dir);
  if (!url || !token || !deployed) throw new Error("Nothing is deployed yet. Run edgeload deploy --on cloudflare first");
  const { options } = optionsFor(config, request);
  const place = rejecting(() => placement(options));
  const id = crypto.randomUUID();
  const path = `/deploys/${deployed}/runs/${id}`;

  const ask: Ask = async (body) => {
    const response = await fetch(new URL(path, url), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...place, ...body }),
    });
    if (response.ok) return response.json();
    const message = `${body.ask} returned HTTP ${response.status}${await errorDetail(response)}`;
    throw response.status === 400 ? new Rejected(message) : new HttpError(message, response.status);
  };

  async function ready() {
    const until = Date.now() + START_TIMEOUT_MS;
    for (let attempt = 0; ; attempt++) {
      const answer = await ask<Ready>({ ask: "version" }).catch((error) => {
        if (!isSpreading(error) || Date.now() >= until) throw error;
      });
      if (answer?.ready) return;
      if (Date.now() >= until) throw new Error("The new version did not reach every region. Run the test again. If the Worker was deleted, run edgeload deploy --on cloudflare first");
      if (!attempt) console.error("Waiting for every region to have the new version");
      await delay(1000, undefined, { signal }).catch(() => { throw new Error("Stopped before the test started"); });
    }
  }

  await ready();
  // The start can still reach a place without the new version. Its 404 comes from there, so no runner has started.
  const starting: Ask = async (body) => {
    const until = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      try {
        return await ask(body);
      } catch (error) {
        if (body.ask !== "start" || !(error instanceof HttpError) || error.status !== 404 || Date.now() >= until) throw error;
      }
      await delay(1000, undefined, { signal }).catch(() => { throw new Error("Stopped before the test started"); });
    }
  };
  const run = await lead(starting, id, place, options, request.scenario, request.values);
  let failures = 0;
  return {
    ...run,
    pollMs: 1000,
    async poll(stop) {
      try {
        const current = await run.poll(stop);
        failures = 0;
        return current;
      } catch (error) {
        // The runners go on for a minute without this computer, so a failed poll alone does not end the run.
        if (!isSpreading(error) || ++failures >= MAX_POLL_FAILURES) throw error;
        if (stop) await delay(1000);
      }
    },
  };
};
