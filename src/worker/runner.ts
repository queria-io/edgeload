import { DurableObject } from "cloudflare:workers";
import config from "edgeload-config";
import type { Scenario, Values } from "../config";
import type { WorkerVars } from "../protocol";
import { iterate, iterationsWithin, stageAt, type Stage } from "./iteration";
import { Slots } from "./slots";
import { stats, type Stats } from "./stats";

const TICK_MS = 100;
const SLICE_MS = 10_000;
const SAVE_MS = 2_000;
/** Without a question from the CLI for this long, a runner stops: nobody watches the test any more. */
export const UNWATCHED_MS = 60_000;
/** How long a runner keeps its results after it stopped, for a CLI that asks again. */
const KEEP_MS = 60_000;
/** Iterations a runner has open at most, most of them in a pause. Bounds the memory. */
const MAX_OPEN = 2_000;

export interface RunnerConfig {
  /** Name of the scenario in the config. */
  scenario: string;
  /** What `setup` returned. Removed when the runner stops. */
  values: Record<string, unknown>;
  stages: Stage[];
  /** Instead of the stages: this many iterations at a time, each starting when the one before has ended. */
  concurrency?: number;
  /** Fraction of an iteration (0..1) this runner starts later than the first one, so that runners take turns. */
  phase: number;
  /** When the first tick is due: the same moment for every runner. */
  startAt: number;
  stopAt: number;
  timeoutMs: number;
}

/** Iterations a runner is due to start before a tick. */
export const iterationsBefore = (tick: number, stages: Stage[], phase: number) => iterationsWithin(tick * TICK_MS, stages, phase);

/** The values the scenario asked for by name, without the Worker's own bindings. */
export function scenarioSecrets(env: WorkerVars): Record<string, string> {
  const values = new Map<string, unknown>(Object.entries(env));
  return Object.fromEntries((env.SCENARIO_SECRETS ?? "").split(",").filter(Boolean)
    .map(name => [name, String(values.get(name) ?? "")]));
}

interface Progress {
  config: RunnerConfig;
  firstTickAt?: number;
  tick: number;
  /** No request starts any more. */
  closed: boolean;
  stopped: boolean;
  /** Stopped because the CLI did not ask any more. */
  unwatched?: boolean;
  stats: Stats;
}

/** What a runner answers. `pending` responses are still due. */
export interface Reading { stats: Stats; pending: number; unwatched: boolean }

export class Runner extends DurableObject<WorkerVars> {
  #progress?: Progress;
  #stop = new AbortController();
  #open = 0;
  /** Iterations kept going with `concurrency`. */
  #kept = 0;
  #askedAt = Date.now();
  #slots = new Slots();
  #allowed = new Set(this.env.ALLOWED_HOSTS?.split(",").map(host => host.trim().toLowerCase()).filter(Boolean));

  #secrets = scenarioSecrets(this.env);

  constructor(ctx: DurableObjectState, env: WorkerVars) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const p = this.#progress = await ctx.storage.get<Progress>("progress");
      // A deploy during the run can replace a version that did not measure endpoints.
      if (p) p.stats.endpoints ??= {};
      if (p?.firstTickAt !== undefined && !p.closed) {
        p.stats.restarts++;
        await ctx.storage.put("progress", p);
      }
    });
  }

  version() { return this.env.DEPLOYED; }

  async start(config: RunnerConfig) {
    if (this.#progress) return;
    this.#askedAt = Date.now();
    this.#progress = { config, tick: 0, closed: false, stopped: false, stats: stats() };
    await Promise.all([
      this.ctx.storage.put("progress", this.#progress),
      this.ctx.storage.setAlarm(Date.now()),
    ]);
  }

  snapshot(): Reading {
    this.#askedAt = Date.now();
    return { stats: this.#progress?.stats ?? stats(), pending: this.#slots.active, unwatched: this.#progress?.unwatched ?? false };
  }

  /** Ends the load. */
  async close() {
    const p = this.#progress;
    if (p && !p.closed) {
      p.closed = true;
      this.#slots.close();
      const { config: { stages, phase, stopAt }, firstTickAt, stats, tick } = p;
      if (stats.restarts && firstTickAt !== undefined) {
        // Cloudflare waits some seconds before it goes on with an interrupted alarm, maybe beyond the end.
        const due = Math.max(tick, Math.floor((Math.min(Date.now(), stopAt) - firstTickAt) / TICK_MS));
        stats.droppedIterations += iterationsBefore(due, stages, phase) - iterationsBefore(tick, stages, phase);
      }
      // Only if nobody calls stop().
      await Promise.all([this.ctx.storage.put("progress", p), this.ctx.storage.setAlarm(Date.now() + 2 * p.config.timeoutMs)]);
    }
    return this.snapshot();
  }

  async stop() {
    const p = this.#progress;
    if (p && !p.stopped) {
      p.closed = p.stopped = true;
      this.#slots.close();
      p.config.values = {};
      this.#stop.abort();
      await Promise.all([this.ctx.storage.put("progress", p), this.ctx.storage.setAlarm(Date.now() + KEEP_MS)]);
    }
    return this.snapshot();
  }

  async alarm() {
    const p = this.#progress;
    if (!p) return;
    if (p.stopped) {
      this.#progress = undefined;
      return void await this.ctx.storage.deleteAll();
    }
    if (p.closed) return void await this.stop();
    const { stages, phase, stopAt, timeoutMs } = p.config;
    const values = { ...this.#secrets, ...p.config.values };
    const scenario = config.scenarios[p.config.scenario];
    // Only a deploy during the run can remove it.
    if (!scenario) return void await this.stop();
    const sliceStart = Date.now();
    let savedAt = 0;
    const firstTickAt = p.firstTickAt ??= p.config.startAt;
    const end = Math.min(stopAt, sliceStart + SLICE_MS);
    const { concurrency } = p.config;
    // After a restart, the alarm starts them again.
    for (; concurrency !== undefined && this.#kept < concurrency; this.#kept++) this.ctx.waitUntil(this.#keep(scenario, values, p));
    const slots = (tick: number) => iterationsBefore(tick, stages, phase);
    while (!p.closed) {
      const now = Date.now();
      if (now - this.#askedAt >= UNWATCHED_MS) {
        p.unwatched = true;
        return void await this.stop();
      }
      if (now - savedAt >= SAVE_MS) {
        savedAt = now;
        void this.ctx.storage.put("progress", p);
      }
      const tickAt = concurrency === undefined ? firstTickAt + p.tick * TICK_MS : now + TICK_MS;
      if (now >= end || tickAt >= end) break;
      if (tickAt > now) {
        try { await scheduler.wait(tickAt - now, { signal: this.#stop.signal }); }
        catch (err) { if (!p.closed) throw err; }
        continue;
      }
      const current = Math.floor((now - firstTickAt) / TICK_MS);
      p.stats.droppedIterations += slots(current) - slots(p.tick);
      const count = slots(current + 1) - slots(current);
      const start = Math.max(0, Math.min(count, this.#slots.free, MAX_OPEN - this.#open));
      p.tick = current + 1;
      p.stats.droppedIterations += count - start;
      const stage = stageAt(now - p.config.startAt, stages);
      for (let i = 0; i < start; i++) this.ctx.waitUntil(this.#iteration(scenario, values, p.stats, timeoutMs, stage));
    }
    if (p.closed) return;
    const next = concurrency === undefined ? Math.min(stopAt, firstTickAt + p.tick * TICK_MS) : Date.now();
    if (Date.now() >= stopAt) await this.close();
    else await Promise.all([this.ctx.storage.put("progress", p), this.ctx.storage.setAlarm(next)]);
  }

  /** One iteration after another, from the start of the run to its end. */
  async #keep(scenario: Scenario, values: Values, p: Progress) {
    const { startAt, stopAt, timeoutMs } = p.config;
    await scheduler.wait(Math.max(0, startAt - Date.now()), { signal: this.#stop.signal }).catch(() => undefined);
    while (!p.closed && Date.now() < stopAt) {
      const before = Date.now();
      await this.#iteration(scenario, values, p.stats, timeoutMs);
      // An iteration that sends nothing, such as one that fails at once, must not keep the runner busy.
      if (Date.now() === before) await scheduler.wait(1);
    }
    this.#kept--;
  }

  async #iteration(scenario: Scenario, values: Values, s: Stats, timeoutMs: number, stage?: number) {
    this.#open++;
    await iterate(scenario, values, s, { slots: this.#slots, allowed: this.#allowed, timeoutMs, run: this.#stop.signal, stage });
    this.#open--;
  }
}
