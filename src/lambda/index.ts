import { setMaxListeners } from "node:events";
import config from "edgeload-config";
import { load } from "../load";
import { Slots } from "../worker/slots";
import { stats } from "../worker/stats";
import { MAX_IN_FLIGHT, toWire, type Invocation, type Ready, type Slice, type Wire } from "./protocol";

const MAX_OPEN = 5_000;

const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Time to answer before AWS ends the function. */
const ANSWER_MS = 3_000;

async function send({ scenario: name, durationMs, timeoutMs, ...slice }: Slice, endsAt: number): Promise<Wire> {
  const scenario = config.scenarios[name];
  if (!scenario) throw new Error(`Unknown scenario ${name}`);
  const recorded = stats();
  const slots = new Slots(MAX_IN_FLIGHT);
  const stop = new AbortController();
  setMaxListeners(0, stop.signal);
  const allowed = new Set((process.env.ALLOWED_HOSTS ?? "").split(",").filter(Boolean));
  const open = await load({ ...slice, scenario, maxOpen: MAX_OPEN }, recorded, { slots, allowed, timeoutMs, run: stop.signal, drain: true });
  // The iterations of this slice go on until the end of the test, their last requests until the timeout.
  const left = () => Math.min(slice.startedAt + durationMs, endsAt) - Date.now();
  while (open.size && left() > 0) await pause(Math.min(50, left()));
  slots.close();
  const until = Math.min(Date.now() + timeoutMs + 1_000, endsAt);
  while (slots.active && Date.now() < until) await pause(20);
  stop.abort();
  return toWire(recorded);
}

export const handler = async ({ slice, holdMs = 0 }: Invocation, context: { getRemainingTimeInMillis(): number }): Promise<Ready | Wire> => {
  if (slice) return send(slice, Date.now() + context.getRemainingTimeInMillis() - ANSWER_MS);
  if (holdMs) await pause(holdMs);
  return { deployed: process.env.DEPLOYED ?? "", now: Date.now() };
};
