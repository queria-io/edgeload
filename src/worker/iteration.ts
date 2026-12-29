import type { Scenario, Values } from "../config";
import type { Http } from "../protocol";
import { client, type Client } from "./http";
import { Closed } from "./slots";
import { error, type Stats } from "./stats";

export interface Stage { rate: number; rampTo?: number; durationMs: number }

/** The part of one of `count` runners. */
export const share = (stages: Stage[], count: number) =>
  stages.map((stage) => ({ ...stage, rate: stage.rate / count, ...(stage.rampTo !== undefined && { rampTo: stage.rampTo / count }) }));

/** The part of runner `index` of `count`, when `total` cannot be cut: the first runners get one more. */
export const portion = (total: number, count: number, index: number) => Math.floor(total / count) + (index < total % count ? 1 : 0);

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

/** The stage at `elapsedMs`, when there are several. */
export function stageAt(elapsedMs: number, stages: Stage[]) {
  if (stages.length < 2) return undefined;
  let end = 0;
  const index = stages.findIndex(({ durationMs }) => elapsedMs < (end += durationMs));
  return index < 0 ? stages.length - 1 : index;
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
    if (!signal.aborted && !(err instanceof Closed)) error(s, "script_error");
  } finally {
    await Promise.race([aborted, close()]);
    signal.removeEventListener("abort", abort);
  }
}
