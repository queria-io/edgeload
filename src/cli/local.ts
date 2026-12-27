import { setMaxListeners } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { Config, Values } from "../config";
import type { Point, RunStatus, StartRunRequest } from "../protocol";
import { distribution } from "../worker/histogram";
import { iterate, iterationsWithin } from "../worker/iteration";
import { runOptions, validate } from "../worker/options";
import { point, seriesInterval, type Measured } from "../worker/series";
import { Slots } from "../worker/slots";
import { add, stats, totals } from "../worker/stats";
import { errorRate } from "../outcome";
import { Rejected, type Sender } from "./run";

const TICK_MS = 10;
/** An iteration that is later than this is skipped, so that a pause of the computer does not end in a burst. */
const LATE_MS = 100;
/** Requests in flight at most. */
const MAX_IN_FLIGHT = 1_000;
/** Iterations open at most, most of them in a pause. */
const MAX_OPEN = 10_000;
const POLL_MS = 500;
const MIN_REQUESTS = 100;

type Target = { config: Pick<Config, "scenarios">; hosts: string[]; secrets: Values };

function optionsFor(config: Target["config"], { scenario, overrides }: StartRunRequest) {
  const found = config.scenarios[scenario];
  if (!found) throw new Rejected(`Unknown scenario ${scenario}`);
  try {
    return { scenario: found, options: runOptions(found, overrides) };
  } catch (error) {
    throw new Rejected(error instanceof Error ? error.message : String(error));
  }
}

/** Sends the requests from this computer. */
export const local = ({ config, hosts, secrets }: Target): Sender => async (request) => {
  const { scenario, options } = optionsFor(config, request);
  const { stages, durationMs, timeoutMs } = validate(options);
  const values = { ...secrets, ...request.values };
  const recorded = stats();
  const slots = new Slots(MAX_IN_FLIGHT);
  const stop = new AbortController();
  // Every open request listens to it.
  setMaxListeners(0, stop.signal);
  const client = { slots, allowed: new Set(hosts.map((host) => host.toLowerCase())), timeoutMs, run: stop.signal, drain: true };
  const id = crypto.randomUUID();
  const startedAt = Date.now();
  const elapsed = () => Math.min(Date.now() - startedAt, durationMs);
  const series: Point[] = [];
  let measured: Measured = { elapsedMs: 0, stats: stats() };
  let final: RunStatus | undefined;

  async function send() {
    let handled = 0;
    let open = 0;
    while (!stop.signal.aborted) {
      const now = Date.now() - startedAt;
      const late = Math.max(handled, iterationsWithin(Math.min(durationMs, now - LATE_MS), stages));
      const due = Math.max(late, iterationsWithin(Math.min(durationMs, now), stages));
      const count = Math.max(0, Math.min(due - late, slots.free, MAX_OPEN - open));
      recorded.droppedIterations += due - handled - count;
      handled = due;
      for (let i = 0; i < count; i++) {
        open++;
        void iterate(scenario, values, recorded, client).finally(() => { open--; });
      }
      if (now >= durationMs) return slots.close();
      await delay(TICK_MS);
    }
  }

  const status = (state: RunStatus["state"] = "running", reason?: string): RunStatus => {
    const elapsedMs = elapsed();
    const total = totals(recorded, elapsedMs);
    return {
      id, state, reason, options, startedAt, elapsedMs, total,
      distribution: distribution(recorded.latency), regions: [{ region: "local", runners: 1, ...total }],
    };
  };

  function measure(interval: number) {
    const now = { elapsedMs: elapsed(), stats: stats() };
    if (now.elapsedMs - measured.elapsedMs < interval) return;
    add(now.stats, recorded);
    series.push(point(now, measured));
    measured = now;
  }

  function end(state: RunStatus["state"], reason?: string) {
    slots.close();
    stop.abort();
    measure(500);
    return final = status(state, reason);
  }

  const sending = send();
  return {
    status: status(),
    pollMs: POLL_MS,
    async poll(stopped) {
      if (final) return final;
      if (stopped) return end("stopped");
      const now = Date.now() - startedAt;
      if (now >= durationMs) {
        await sending;
        // Every request ends by its timeout, so the slow ones are in the result too.
        return slots.active && now < durationMs + timeoutMs + 1_000 ? status() : end("done");
      }
      measure(0.9 * seriesInterval(durationMs));
      const current = status();
      const limit = options.abortOnErrorRate;
      return limit !== undefined && current.total.requests >= MIN_REQUESTS && errorRate(current.total) > limit
        ? end("aborted", `error rate ${errorRate(current.total)} > ${limit}`) : current;
    },
    async result() { return { status: final ?? status(), series }; },
  };
};
