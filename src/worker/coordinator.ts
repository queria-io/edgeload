import { DurableObject } from "cloudflare:workers";
import type { Finished, Hint, Options, Point, RunStatus, WorkerVars } from "../protocol";
import type { Runner } from "./runner";
import { isHint, validate } from "./options";
import { distribution } from "./histogram";
import { point, seriesInterval, type Measured } from "./series";
import { share } from "./iteration";
import { attempts, errorRate } from "../outcome";
import { add, endpoints, stats, totals, type Stats } from "./stats";

export interface Env extends WorkerVars {
  COORDINATOR: DurableObjectNamespace<Coordinator>;
  RUNNER: DurableObjectNamespace<Runner>;
}

const WATCH_MS = 2_000;
/** How often to look for the last responses. */
const DRAIN_MS = 1_000;
/** How long to wait for every region to have this version, before the CLI asks again. */
const READY_MS = 15_000;
const READY_INTERVAL_MS = 500;
/** Time for a batch of runners to get ready, so that all of them start at the same moment. */
const BATCH_START_MS = 300;
/** How long the result stays in the Worker. */
const KEEP_MS = 86_400_000;
const MIN_REQUESTS = 100;
const BATCH_SIZE = 6;
const MAX_RATE_PER_RUNNER = 50;

interface Run {
  id: string;
  scenario: string;
  options: Options;
  regions: Hint[];
  runners: number;
  startedAt: number;
  stopAt: number;
  timeoutMs: number;
  ending?: { state: "done" | "aborted" | "stopped"; at: number; reason?: string };
  final?: RunStatus;
}

/** The regions of a run and the runners in each. */
export function placement(options: Options) {
  const { ratePerRunner = MAX_RATE_PER_RUNNER } = options;
  const { maxRate, concurrency, regions: given } = validate(options);
  if (concurrency !== undefined) throw new Error("concurrency is not available with --on yet. Set a rate");
  const regions = given.filter(isHint);
  if (regions.length < given.length) throw new Error("Invalid regions: Cloudflare has no regions of AWS");
  if (ratePerRunner > MAX_RATE_PER_RUNNER) throw new Error(`Invalid ratePerRunner: expected at most ${MAX_RATE_PER_RUNNER} on Cloudflare`);
  return { regions, runners: Math.max(1, Math.ceil(maxRate / regions.length / ratePerRunner)) };
}

export class Coordinator extends DurableObject<Env> {
  #queue: Promise<unknown> = Promise.resolve();
  #cached?: { at: number; byRegion: Stats[] };
  /** Everything up to the last point of the series. Lost if the object restarts; the series then has a gap. */
  #measured?: Measured;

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
        const versions = await this.#fanOut({ id, regions, runners }, (runner) => runner.version());
        if (versions.every((version) => version === deployed)) return true;
      } catch (err) {
        console.warn("Not every region has the Worker yet", err);
      }
      if (Date.now() >= until) return false;
      await scheduler.wait(READY_INTERVAL_MS);
    }
  }

  async start(id: string, scenario: string, options: Options, values: Record<string, unknown>) {
    return this.#serial(async () => {
      const { stages, durationMs, timeoutMs } = validate(options);
      const { regions, runners } = placement(options);
      const startedAt = Date.now() + BATCH_START_MS * Math.ceil(regions.length * runners / BATCH_SIZE);
      const run: Run = { id, scenario, options, regions, startedAt, stopAt: startedAt + durationMs, timeoutMs, runners };
      await Promise.all([this.ctx.storage.put("run", run), this.ctx.storage.setAlarm(Math.min(run.stopAt, startedAt + WATCH_MS))]);
      try {
        await this.#fanOut(run, (runner, region, i) => runner.start({
          scenario, values,
          stages: share(stages, regions.length * runners), startAt: startedAt, stopAt: run.stopAt, timeoutMs,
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

  /** A run that has ended, with its course. The CLI saves it on the computer. */
  async result(): Promise<Finished | undefined> {
    const run = await this.ctx.storage.get<Run>("run");
    return run?.final && { status: run.final, series: await this.ctx.storage.get<Point[]>("series") ?? [] };
  }

  async alarm() {
    const run = await this.ctx.storage.get<Run>("run");
    if (run?.final) await this.ctx.storage.deleteAll();
    else await this.status();
  }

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
      let pending = false;
      const byRegion = await this.#sum(run, async (runner) => {
        const closed = await runner.close();
        pending ||= closed.pending > 0;
        return closed.stats;
      });
      // Every request ends by its timeout, so the slow ones are in the result too.
      if (!pending || now >= run.stopAt + run.timeoutMs + DRAIN_MS) return this.#finish(run, "done");
      await this.ctx.storage.setAlarm(now + DRAIN_MS);
      return this.#status(run, byRegion);
    }
    if (!this.#cached || now - this.#cached.at >= 500) {
      this.#cached = { at: now, byRegion: await this.#sum(run, (runner) => runner.snapshot()) };
    }
    await this.#measure(run, this.#cached.byRegion, this.#cached.at - run.startedAt);
    const status = this.#status(run, this.#cached.byRegion);
    const threshold = run.options.abortOnErrorRate;
    if (threshold !== undefined && attempts(status.total) >= MIN_REQUESTS) {
      const rate = errorRate(status.total);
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
    const byRegion = await this.#sum(run, (runner) => runner.stop());
    const status = this.#status(run, byRegion);
    await this.#measure(run, byRegion, status.elapsedMs);
    run.final = status;
    await Promise.all([this.ctx.storage.put("run", run), this.ctx.storage.setAlarm(Date.now() + KEEP_MS)]);
    return run.final;
  }

  /** Adds a point to the series when enough time has passed since the last one. */
  async #measure(run: Run, byRegion: Stats[], elapsedMs: number) {
    const last = this.#measured ?? (await this.ctx.storage.get("series") ? undefined : { elapsedMs: 0, stats: stats() });
    const interval = run.ending ? 500 : seriesInterval(run.stopAt - run.startedAt);
    // Alarms come a little early or late.
    if (last && elapsedMs - last.elapsedMs < 0.9 * interval) return;
    const all = stats();
    for (const region of byRegion) add(all, region);
    this.#measured = { elapsedMs, stats: all };
    if (!last) return;
    const added = point(this.#measured, last);
    await this.ctx.storage.put("series", [...await this.ctx.storage.get<Point[]>("series") ?? [], added]);
  }

  /** The stats of each region, added up as they arrive: those of all runners at once may not fit in the memory. */
  async #sum(run: Run, read: (runner: DurableObjectStub<Runner>) => Promise<Stats>) {
    const byRegion = run.regions.map(stats);
    await this.#fanOut(run, async (runner, region) => {
      const sample = await read(runner);
      const sum = byRegion[region];
      if (sum) add(sum, sample);
    });
    return byRegion;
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

  #status(run: Run, byRegion: Stats[]): RunStatus {
    const elapsedMs = Math.max(0, Math.min(run.stopAt, run.ending?.at ?? Date.now()) - run.startedAt);
    const all = stats();
    const regions = run.regions.map((region, i) => {
      const summary = byRegion[i] ?? stats();
      add(all, summary);
      return { region, runners: run.runners, ...totals(summary, elapsedMs) };
    });
    return {
      id: run.id, state: run.ending?.state ?? "running", reason: run.ending?.reason,
      options: run.options, startedAt: run.startedAt, elapsedMs, total: totals(all, elapsedMs), distribution: distribution(all.latency), regions, endpoints: endpoints(all),
    };
  }
}
