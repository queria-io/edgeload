import type { Options, RunStatus, Totals } from "./protocol";
import { iterationsWithin } from "./worker/iteration";
import { isAws, milliseconds, validate } from "./worker/options";

/** The requests, and the iterations that ended with an error of `run`, which is not a request. */
export const attempts = ({ requests, errors }: Pick<Totals, "requests" | "errors">) => requests + (errors.script_error ?? 0);

export function errorRate(totals: Pick<Totals, "requests" | "errors">) {
  const all = attempts(totals);
  return all ? Object.values(totals.errors).reduce((sum, count) => sum + count, 0) / all : 0;
}

const percent = (value: number) => `${Number((100 * value).toFixed(2))}%`;
const LATENCIES = ["p50", "p75", "p90", "p95", "p99", "max"] as const;

/** What the run had to meet, such as "p95 up to 500ms". */
export const criteria = ({ pass = {} }: Options) => [
  ...LATENCIES.flatMap((key) => pass[key] === undefined ? [] : `${key} up to ${pass[key]}`),
  ...(pass.errorRate === undefined ? [] : [`errors up to ${percent(pass.errorRate)}`]),
].join(", ");

/** Regions that should have sent something but did not, so that the result does not stand for them. */
function silentRegions({ options, regions }: RunStatus) {
  const { stages, concurrency, durationMs } = validate(options);
  if (concurrency !== undefined) return [];
  const expected = iterationsWithin(durationMs, stages) / regions.length;
  // With fewer iterations, some region may have none.
  return expected < 2 ? [] : regions.filter(({ iterations, droppedIterations }) => !iterations && !droppedIterations);
}

/** Why a run that reached its end still counts as failed. */
export function failure(status: RunStatus) {
  const { state, total, options: { pass = {} } } = status;
  if (state !== "done") return;
  if (!total.requests) return total.errors.script_error ? "No request completed: run threw an error in every iteration" : "No request completed";
  const silent = silentRegions(status).map(({ region }) => region);
  if (silent.length) return `No requests were sent from ${silent.join(", ")}. Run the test again`;
  if (errorRate(total) === 1) {
    const kinds = Object.keys(total.errors);
    const local = status.regions.some(({ region }) => region === "local");
    if (kinds.every((kind) => kind === "timeout" || kind === "network")) {
      const inAws = status.regions.some(({ region }) => isAws(region));
      return `Every request failed. Check that the host can be reached${local ? "" : inAws ? " from the internet, or from the VPC of the functions" : " from the internet"}`;
    }
    if (kinds.every((kind) => kind === "status_4xx")) {
      return `Every request failed. The target refused them. Check the URL and the login${local ? "" : ", and whether the target blocks bots or requests from data centers"}`;
    }
    return "Every request failed";
  }
  const exceeded = LATENCIES.flatMap((key) => {
    const limit = pass[key];
    const value = total.latencyMs?.[key] ?? 0;
    return limit !== undefined && value > milliseconds(limit) ? `${key} is ${Number(value.toFixed(1))} ms, more than ${limit}` : [];
  });
  if (pass.errorRate !== undefined && errorRate(total) > pass.errorRate) {
    exceeded.push(`${percent(errorRate(total))} of the requests failed, more than ${percent(pass.errorRate)}`);
  }
  return exceeded.length ? exceeded.join("; ") : undefined;
}

/** The result of a run in one word. */
export const outcome = (status: RunStatus) => status.state === "done" ? failure(status) ? "failed" : "ok" : status.state;
