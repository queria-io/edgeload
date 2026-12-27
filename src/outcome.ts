import type { RunStatus } from "./protocol";

/** Why a run that reached its end still counts as failed. */
export function failure({ state, total }: RunStatus) {
  if (state !== "done") return;
  if (!total.requests) return "No request completed";
  const errors = Object.values(total.errors).reduce((sum, count) => sum + count, 0);
  if (errors >= total.requests) return "Every request failed";
}

/** The result of a run in one word. */
export const outcome = (status: RunStatus) => status.state === "done" ? failure(status) ? "failed" : "ok" : status.state;
