import type { Scenario, Values } from "../config";
import type { Http } from "../protocol";
import { client, type Client } from "./http";
import { Closed } from "./slots";
import { error, type Stats } from "./stats";

export interface Stage { rate: number; rampTo?: number; durationMs: number }

/** The part of one of `count` runners. */
export const share = (stages: Stage[], count: number) =>
  stages.map((stage) => ({ ...stage, rate: stage.rate / count, ...(stage.rampTo !== undefined && { rampTo: stage.rampTo / count }) }));

/** Iterations due to start within the first `elapsedMs`. `phase` (0..1) is the part of an iteration by which all start later. */
export function iterationsWithin(elapsedMs: number, stages: Stage[], phase = 0) {
  let left = elapsedMs;
  let started = 0;
  for (const { rate, rampTo = rate, durationMs } of stages) {
    const ms = Math.min(left, durationMs);
    started += (rate + (rampTo - rate) * ms / durationMs / 2) * ms / 1000;
    left = Math.max(0, left - durationMs);
  }
  // Without the margin, a rounding error can add an iteration.
  return Math.ceil(started - phase - 1e-9);
}

async function steps(scenario: Scenario, http: Http, values: Values) {
  if (scenario.run) return scenario.run(http, values);
  const { url, headers, check } = scenario;
  return http.get(url, { check, headers: typeof headers === "function" ? headers(values) : headers });
}

/** Runs the scenario once and records its requests. Ends early when `options.run` is aborted. */
export async function iterate(scenario: Scenario, values: Values, s: Stats, options: Client) {
  s.iterations++;
  const signal = options.run;
  const { http, close } = client(s, { ...options, values });
  let abort: () => void = () => undefined;
  const aborted = new Promise<void>(resolve => {
    abort = resolve;
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    await Promise.race([aborted, steps(scenario, http, values)]);
  } catch (err) {
    if (!signal.aborted && !(err instanceof Closed)) {
      s.requests++;
      error(s, "script_error");
    }
  } finally {
    await Promise.race([aborted, close()]);
    signal.removeEventListener("abort", abort);
  }
}
