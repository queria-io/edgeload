import type { Scenario, Values } from "./config";
import type { Client } from "./worker/http";
import { iterate, iterationsWithin, stageAt, type Stage } from "./worker/iteration";
import type { Stats } from "./worker/stats";

const TICK_MS = 10;
/** An iteration that is later than this is skipped, so that a pause of the computer does not end in a burst. */
const LATE_MS = 100;

export interface Load {
  scenario: Scenario;
  values: Values;
  stages: Stage[];
  /** Instead of the stages: this many iterations at a time, each starting when the one before has ended. */
  concurrency?: number;
  /** Fraction of an iteration (0..1) by which all start later, so that runners take turns. */
  phase?: number;
  /** When the test started or will start. */
  startedAt: number;
  /** The part of the test to send, from its start. */
  fromMs: number;
  toMs: number;
  /** Iterations open at most, most of them in a pause. */
  maxOpen: number;
}

/** Starts the iterations that are due in Node.js. Returns those still open at the end. */
export async function load({ scenario, values, stages, concurrency, phase = 0, startedAt, fromMs, toMs, maxOpen }: Load, recorded: Stats, client: Client) {
  if (concurrency !== undefined) {
    const until = startedAt + toMs;
    await new Promise((resolve) => { setTimeout(resolve, Math.max(0, startedAt + fromMs - Date.now())); });
    const keep = async () => {
      while (!client.run.aborted && !client.slots.closed && Date.now() < until) {
        const before = Date.now();
        await iterate(scenario, values, recorded, client);
        // An iteration that sends nothing, such as one that fails at once, must not keep the computer busy.
        if (Date.now() === before) await new Promise((resolve) => { setTimeout(resolve, 1); });
      }
    };
    const open = new Set<Promise<void>>();
    for (let i = 0; i < concurrency; i++) {
      const kept: Promise<void> = keep().finally(() => { open.delete(kept); });
      open.add(kept);
    }
    const ended = Promise.all(open);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([ended, new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, until - Date.now())); })]);
    clearTimeout(timer);
    return open;
  }
  const within = (ms: number) => iterationsWithin(Math.min(toMs, Math.max(fromMs, ms)), stages, phase);
  const open = new Set<Promise<void>>();
  let handled = within(fromMs);
  while (!client.run.aborted) {
    const now = Date.now() - startedAt;
    const late = Math.max(handled, within(now - LATE_MS));
    const due = Math.max(late, within(now));
    const count = Math.max(0, Math.min(due - late, client.slots.free, maxOpen - open.size));
    recorded.droppedIterations += due - handled - count;
    handled = due;
    const stage = stageAt(now, stages);
    for (let i = 0; i < count; i++) {
      const iteration: Promise<void> = iterate(scenario, values, recorded, { ...client, stage }).finally(() => { open.delete(iteration); });
      open.add(iteration);
    }
    if (now >= toMs) break;
    await new Promise((resolve) => { setTimeout(resolve, now < fromMs ? fromMs - now : TICK_MS); });
  }
  return open;
}
