import { DurableObject } from "cloudflare:workers";
import type { Options, Region, RunStatus, WorkerVars } from "../protocol";
import type { History, Point } from "./history";
import type { Runner } from "./runner";
import { validate } from "./options";
import { distribution, quantile, since } from "./histogram";
import { add, stats, totals, type Stats } from "./stats";

export interface Env extends WorkerVars {
  COORDINATOR: DurableObjectNamespace<Coordinator>;
  RUNNER: DurableObjectNamespace<Runner>;
  HISTORY: DurableObjectNamespace<History>;
}

const WATCH_MS = 2_000;
/** How often to look for the last responses. */
const DRAIN_MS = 1_000;
/** How long to wait for every region to have this version, before the CLI asks again. */
const READY_MS = 15_000;
const READY_INTERVAL_MS = 500;
/** Time for a batch of runners to get ready, so that all of them start at the same moment. */
const BATCH_START_MS = 300;
const MIN_REQUESTS = 100;
const BATCH_SIZE = 6;
const MAX_POINTS = 60;

export interface Labels { title: string; note: string; sequence: string | null }

interface Run extends Labels {
  id: string;
  scenario: string;
  options: Options;
  regions: Region[];
  runners: number;
  startedAt: number;
  stopAt: number;
  timeoutMs: number;
  ending?: { state: "done" | "aborted" | "stopped"; at: number; reason?: string };
  final?: RunStatus;
}

/** The regions of a run and the runners in each. */
function placement(options: Options) {
  const { maxRate, regions, ratePerRunner } = validate(options);
  return { regions, runners: Math.max(1, Math.ceil(maxRate / regions.length / ratePerRunner)) };
}

export class Coordinator extends DurableObject<Env> {
  #queue: Promise<unknown> = Promise.resolve();
  #cached?: { at: number; samples: Stats[] };
  /** Everything up to the last point of the series. Lost if the object restarts; the series then has a gap. */
  #measured?: { elapsedMs: number; stats: Stats };

  /**
   * Whether the runners of this run have this version. A deploy arrives in each region at a different time:
   * a runner that starts too early is missing, or restarts during the run when its version is replaced.
   */
  async prepare(id: string, options: Options, deployed?: string) {
    if (this.env.DEPLOYED !== deployed) return false;
    const { regions, runners } = placement(options);
    const until = Date.now() + READY_MS;
    for (;;) {
      try {
        const versions = await Promise.all([
          this.env.HISTORY.getByName("history").version(),
          this.#fanOut({ id, regions, runners }, (runner) => runner.version()),
        ]);
        if (versions.flat().every((version) => version === deployed)) return true;
      } catch (err) {
        console.warn("Not every region has the Worker yet", err);
      }
      if (Date.now() >= until) return false;
      await scheduler.wait(READY_INTERVAL_MS);
    }
  }

  async start(id: string, scenario: string, options: Options, labels: Labels, values: Record<string, unknown>) {
    return this.#serial(async () => {
      const { stages, durationMs, timeoutMs } = validate(options);
      const { regions, runners } = placement(options);
      const startedAt = Date.now() + BATCH_START_MS * Math.ceil(regions.length * runners / BATCH_SIZE);
      const run: Run = { ...labels, id, scenario, options, regions, startedAt, stopAt: startedAt + durationMs, timeoutMs, runners };
      await Promise.all([this.ctx.storage.put("run", run), this.ctx.storage.setAlarm(Math.min(run.stopAt, startedAt + WATCH_MS))]);
      try {
        await this.#fanOut(run, (runner, region, i) => runner.start({
          scenario, values,
          stages: stages.map((stage) => ({ ...stage, rate: stage.rate / regions.length / runners })), startAt: startedAt, stopAt: run.stopAt, timeoutMs,
          phase: (i * regions.length + region) / (regions.length * runners),
        }));
      } catch (err) {
        console.error("Could not start all runners", err);
        await this.#finish(run, "aborted", "Could not start all runners");
        throw err;
      }
      return this.#status(run, []);
    });
  }

  status(stop = false) { return this.#serial(() => this.#poll(stop)); }
  async alarm() { await this.status(); }

  #serial<T>(work: () => Promise<T>) {
    const result = this.#queue.then(work);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #poll(stop: boolean) {
    const run = await this.ctx.storage.get<Run>("run");
    if (!run || run.final) return run?.final;
    const now = Date.now();
    if (run.ending) return this.#finish(run, run.ending.state);
    if (stop) return this.#finish(run, "stopped");
    if (now >= run.stopAt) {
      const closed = await this.#fanOut(run, runner => runner.close());
      const pending = closed.some((runner) => runner.pending > 0);
      // Every request ends by its timeout, so the slow ones are in the result too.
      if (!pending || now >= run.stopAt + run.timeoutMs + DRAIN_MS) return this.#finish(run, "done");
      await this.ctx.storage.setAlarm(now + DRAIN_MS);
      return this.#status(run, closed.map((runner) => runner.stats));
    }
    if (!this.#cached || now - this.#cached.at >= 500) {
      this.#cached = { at: now, samples: await this.#fanOut(run, runner => runner.snapshot()) };
    }
    await this.#measure(run, this.#cached.samples, this.#cached.at - run.startedAt);
    const status = this.#status(run, this.#cached.samples);
    const { requests, errors } = status.total;
    const threshold = run.options.abortOnErrorRate;
    if (threshold !== undefined && requests >= MIN_REQUESTS) {
      const rate = Object.values(errors).reduce((a, b) => a + b, 0) / requests;
      if (rate > threshold) return this.#finish(run, "aborted", `error rate ${rate} > ${threshold}`);
    }
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Math.min(run.stopAt, Date.now() + WATCH_MS));
    }
    return status;
  }

  async #finish(run: Run, state: NonNullable<Run["ending"]>["state"], reason?: string) {
    if (!run.ending) {
      run.ending = { state, at: state === "done" ? run.stopAt : Date.now(), reason };
      await this.ctx.storage.put("run", run);
    }
    const samples = await this.#fanOut(run, runner => runner.stop());
    const status = this.#status(run, samples);
    await this.#measure(run, samples, status.elapsedMs);
    const series = await this.ctx.storage.get<Point[]>("series") ?? [];
    try {
      await this.env.HISTORY.getByName("history").add({ title: run.title, note: run.note, sequence: run.sequence, status, series });
    } catch (err) {
      // The run itself is fine: only its result page is missing.
      console.error("Could not save the result", err);
    }
    run.final = status;
    await Promise.all([this.ctx.storage.put("run", run), this.ctx.storage.deleteAlarm()]);
    return run.final;
  }

  /** Adds a point to the series when enough time has passed since the last one. */
  async #measure(run: Run, samples: Stats[], elapsedMs: number) {
    const last = this.#measured ?? (await this.ctx.storage.get("series") ? undefined : { elapsedMs: 0, stats: stats() });
    const interval = run.ending ? 500 : Math.max(WATCH_MS, (run.stopAt - run.startedAt) / MAX_POINTS);
    // Alarms come a little early or late.
    if (last && elapsedMs - last.elapsedMs < 0.9 * interval) return;
    const all = stats();
    for (const sample of samples) add(all, sample);
    this.#measured = { elapsedMs, stats: all };
    if (!last) return;
    const latency = since(all.latency, last.stats.latency);
    const point: Point = {
      elapsedMs, rps: Math.max(0, all.requests - last.stats.requests) * 1000 / (elapsedMs - last.elapsedMs),
      p50: quantile(latency, .5), p95: quantile(latency, .95),
    };
    await this.ctx.storage.put("series", [...await this.ctx.storage.get<Point[]>("series") ?? [], point]);
  }

  async #fanOut<T>(run: Pick<Run, "id" | "regions" | "runners">, call: (runner: DurableObjectStub<Runner>, region: number, i: number) => Promise<T>) {
    const result: T[] = [];
    const failures: unknown[] = [];
    const count = run.regions.length * run.runners;
    for (let i = 0; i < count; i += BATCH_SIZE) {
      const batch = Array.from({ length: Math.min(BATCH_SIZE, count - i) }, async (_, j) => {
        const index = i + j;
        const regionIndex = Math.floor(index / run.runners);
        const runnerIndex = index % run.runners;
        const region = run.regions[regionIndex];
        const id = this.env.RUNNER.idFromName(`${run.id}:${region}:${runnerIndex}`);
        return call(this.env.RUNNER.get(id, { locationHint: region }), regionIndex, runnerIndex);
      });
      const settled = await Promise.allSettled(batch);
      for (const item of settled) {
        if (item.status === "rejected") failures.push(item.reason);
        else result.push(item.value);
      }
    }
    if (failures.length) {
      // The errors of an AggregateError are not in the logs.
      throw new AggregateError(failures, `Could not reach ${failures.length} of ${count} runners: ${failures[0]}`);
    }
    return result;
  }

  #status(run: Run, samples: Stats[]): RunStatus {
    const elapsedMs = Math.max(0, Math.min(run.stopAt, run.ending?.at ?? Date.now()) - run.startedAt);
    const all = stats();
    const regions = run.regions.map((region, i) => {
      const summary = stats();
      for (const sample of samples.slice(i * run.runners, (i + 1) * run.runners)) add(summary, sample);
      add(all, summary);
      return { region, runners: run.runners, ...totals(summary, elapsedMs) };
    });
    return {
      id: run.id, state: run.ending?.state ?? "running", reason: run.ending?.reason,
      options: run.options, startedAt: run.startedAt, elapsedMs, total: totals(all, elapsedMs), distribution: distribution(all.latency), regions,
    };
  }
}
