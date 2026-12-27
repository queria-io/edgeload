import { DurableObject } from "cloudflare:workers";
import config from "edgeload-config";
import type { Scenario, Values } from "../config";
import { MAX_IN_FLIGHT, type Http, type WorkerVars } from "../protocol";
import { client } from "./http";
import { error, stats, type Stats } from "./stats";

const TICK_MS = 100;
const SLICE_MS = 10_000;

interface RunnerStage { rate: number; durationMs: number }

export interface RunnerConfig {
  /** Name of the scenario in the config. */
  scenario: string;
  /** What `setup` returned. Removed when the runner stops. */
  values: Record<string, unknown>;
  stages: RunnerStage[];
  /** Fraction of an iteration (0..1) this runner starts later than the first one, so that runners take turns. */
  phase: number;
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
  return Math.ceil(started - phase);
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
  stopped: boolean;
  stats: Stats;
}

export class Runner extends DurableObject<WorkerVars> {
  #progress?: Progress;
  #stop = new AbortController();
  #inFlight = 0;
  #allowed = new Set(this.env.ALLOWED_HOSTS?.split(",").map(host => host.trim().toLowerCase()).filter(Boolean));

  #secrets = scenarioSecrets(this.env);

  constructor(ctx: DurableObjectState, env: WorkerVars) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.#progress = await ctx.storage.get("progress"); });
  }

  async start(config: RunnerConfig) {
    if (this.#progress) return;
    this.#progress = { config, tick: 0, stopped: false, stats: stats() };
    await Promise.all([
      this.ctx.storage.put("progress", this.#progress),
      this.ctx.storage.setAlarm(Date.now()),
    ]);
  }

  snapshot() { return this.#progress?.stats ?? stats(); }

  async stop() {
    const p = this.#progress;
    if (p && !p.stopped) {
      p.stopped = true;
      p.config.values = {};
      this.#stop.abort();
      await Promise.all([this.ctx.storage.put("progress", p), this.ctx.storage.deleteAlarm()]);
    }
    return this.snapshot();
  }

  async alarm() {
    const p = this.#progress;
    if (!p || p.stopped) return;
    const { stages, phase, stopAt, timeoutMs } = p.config;
    const values = { ...this.#secrets, ...p.config.values };
    const scenario = config.scenarios[p.config.scenario];
    // Only a deploy during the run can remove it.
    if (!scenario) return void await this.stop();
    const sliceStart = Date.now();
    const firstTickAt = p.firstTickAt ??= sliceStart;
    const end = Math.min(stopAt, sliceStart + SLICE_MS);
    const slots = (tick: number) => iterationsBefore(tick, stages, phase);
    while (!p.stopped) {
      const now = Date.now();
      const tickAt = firstTickAt + p.tick * TICK_MS;
      if (now >= end || tickAt >= end) break;
      if (tickAt > now) {
        try { await scheduler.wait(tickAt - now, { signal: this.#stop.signal }); }
        catch (err) { if (!p.stopped) throw err; }
        continue;
      }
      const current = Math.floor((now - firstTickAt) / TICK_MS);
      p.stats.droppedIterations += slots(current) - slots(p.tick);
      const count = slots(current + 1) - slots(current);
      const start = Math.min(count, MAX_IN_FLIGHT - this.#inFlight);
      p.tick = current + 1;
      p.stats.droppedIterations += count - start;
      for (let i = 0; i < start; i++) this.ctx.waitUntil(this.#iteration(scenario, values, p.stats, timeoutMs));
    }
    if (p.stopped) return;
    const next = Math.min(stopAt, firstTickAt + p.tick * TICK_MS);
    if (Date.now() >= stopAt) await this.stop();
    else await Promise.all([this.ctx.storage.put("progress", p), this.ctx.storage.setAlarm(next)]);
  }

  async #iteration(scenario: Scenario, values: Values, s: Stats, timeoutMs: number) {
    s.iterations++;
    this.#inFlight++;
    const signal = this.#stop.signal;
    const { http, close } = client(s, this.#allowed, timeoutMs, signal);
    let abort: () => void = () => undefined;
    try {
      await Promise.race([
        new Promise<void>(resolve => {
          abort = resolve;
          signal.addEventListener("abort", abort, { once: true });
        }),
        steps(scenario, http, values),
      ]);
    } catch {
      if (!signal.aborted) {
        s.requests++;
        error(s, "script_error");
      }
    } finally {
      signal.removeEventListener("abort", abort);
      close();
      this.#inFlight--;
    }
  }
}
