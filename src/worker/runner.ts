import { DurableObject } from "cloudflare:workers";
import config from "edgeload-config";
import type { Scenario, Values } from "../config";
import type { Http, WorkerVars } from "../protocol";
import { client } from "./http";
import { Closed, Slots } from "./slots";
import { error, stats, type Stats } from "./stats";

const TICK_MS = 100;
const SLICE_MS = 10_000;
const SAVE_MS = 2_000;
/** Iterations a runner has open at most, most of them in a pause. Bounds the memory. */
const MAX_OPEN = 2_000;

interface RunnerStage { rate: number; durationMs: number }

export interface RunnerConfig {
  /** Name of the scenario in the config. */
  scenario: string;
  /** What `setup` returned. Removed when the runner stops. */
  values: Record<string, unknown>;
  stages: RunnerStage[];
  /** Fraction of an iteration (0..1) this runner starts later than the first one, so that runners take turns. */
  phase: number;
  /** When the first tick is due: the same moment for every runner. */
  startAt: number;
  stopAt: number;
  timeoutMs: number;
}

/** Iterations a runner is due to start before a tick. */
export function iterationsBefore(tick: number, stages: RunnerStage[], phase: number) {
  let left = tick * TICK_MS;
  let started = 0;
  for (const { rate, durationMs } of stages) {
    started += rate * Math.min(left, durationMs) / 1000;
    left = Math.max(0, left - durationMs);
  }
  // Without the margin, a rounding error can add an iteration.
  return Math.ceil(started - phase - 1e-9);
}

/** The values the scenario asked for by name, without the Worker's own bindings. */
export function scenarioSecrets(env: WorkerVars): Record<string, string> {
  const values = new Map<string, unknown>(Object.entries(env));
  return Object.fromEntries((env.SCENARIO_SECRETS ?? "").split(",").filter(Boolean)
    .map(name => [name, String(values.get(name) ?? "")]));
}

async function steps(scenario: Scenario, http: Http, values: Values) {
  if (scenario.run) return scenario.run(http, values);
  const { url, headers } = scenario;
  return http.get(url, { headers: typeof headers === "function" ? headers(values) : headers });
}

interface Progress {
  config: RunnerConfig;
  firstTickAt?: number;
  tick: number;
  /** No request starts any more. */
  closed: boolean;
  stopped: boolean;
  stats: Stats;
}

export class Runner extends DurableObject<WorkerVars> {
  #progress?: Progress;
  #stop = new AbortController();
  #open = 0;
  #slots = new Slots();
  #allowed = new Set(this.env.ALLOWED_HOSTS?.split(",").map(host => host.trim().toLowerCase()).filter(Boolean));

  #secrets = scenarioSecrets(this.env);

  constructor(ctx: DurableObjectState, env: WorkerVars) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const p = this.#progress = await ctx.storage.get<Progress>("progress");
      if (p?.firstTickAt !== undefined && !p.closed) {
        p.stats.restarts++;
        await ctx.storage.put("progress", p);
      }
    });
  }

  version() { return this.env.DEPLOYED; }

  async start(config: RunnerConfig) {
    if (this.#progress) return;
    this.#progress = { config, tick: 0, closed: false, stopped: false, stats: stats() };
    await Promise.all([
      this.ctx.storage.put("progress", this.#progress),
      this.ctx.storage.setAlarm(Date.now()),
    ]);
  }

  snapshot() { return this.#progress?.stats ?? stats(); }

  /** Ends the load. `pending` responses are still due. */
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
    return { stats: this.snapshot(), pending: this.#slots.active };
  }

  async stop() {
    const p = this.#progress;
    if (p && !p.stopped) {
      p.closed = p.stopped = true;
      this.#slots.close();
      p.config.values = {};
      this.#stop.abort();
      await Promise.all([this.ctx.storage.put("progress", p), this.ctx.storage.deleteAlarm()]);
    }
    return this.snapshot();
  }

  async alarm() {
    const p = this.#progress;
    if (!p || p.stopped) return;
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
    const slots = (tick: number) => iterationsBefore(tick, stages, phase);
    while (!p.closed) {
      const now = Date.now();
      if (now - savedAt >= SAVE_MS) {
        savedAt = now;
        void this.ctx.storage.put("progress", p);
      }
      const tickAt = firstTickAt + p.tick * TICK_MS;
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
      for (let i = 0; i < start; i++) this.ctx.waitUntil(this.#iteration(scenario, values, p.stats, timeoutMs));
    }
    if (p.closed) return;
    const next = Math.min(stopAt, firstTickAt + p.tick * TICK_MS);
    if (Date.now() >= stopAt) await this.close();
    else await Promise.all([this.ctx.storage.put("progress", p), this.ctx.storage.setAlarm(next)]);
  }

  async #iteration(scenario: Scenario, values: Values, s: Stats, timeoutMs: number) {
    s.iterations++;
    this.#open++;
    const signal = this.#stop.signal;
    const { http, close } = client(s, this.#slots, this.#allowed, timeoutMs, signal);
    let abort: () => void = () => undefined;
    try {
      await Promise.race([
        new Promise<void>(resolve => {
          abort = resolve;
          signal.addEventListener("abort", abort, { once: true });
        }),
        steps(scenario, http, values),
      ]);
    } catch (err) {
      if (!signal.aborted && !(err instanceof Closed)) {
        s.requests++;
        error(s, "script_error");
      }
    } finally {
      signal.removeEventListener("abort", abort);
      close();
      this.#open--;
    }
  }
}
