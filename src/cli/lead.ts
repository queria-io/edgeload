import { MAX_IN_FLIGHT, type Options, type Placement, type Point, type Readings, type RunnersRequest, type RunStatus, type Started } from "../protocol";
import { attempts, errorRate } from "../outcome";
import { distribution } from "../worker/histogram";
import { isHint, stageTexts, validate } from "../worker/options";
import { point, seriesInterval, type Measured } from "../worker/series";
import { add, endpoints, fromWire, stages as stagesOf, stats, totals, type Stats } from "../worker/stats";

/** How long to wait for the last responses beyond the timeout of a request. */
const DRAIN_MS = 1_000;
const MIN_REQUESTS = 100;
const MAX_RATE_PER_RUNNER = 50;

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Asks the runners of one run, at their places. */
export type Ask = <T>(request: Without<RunnersRequest, keyof Placement>) => Promise<T>;

/** The regions of a run and the runners in each. */
export function placement(options: Options): Placement {
  const { ratePerRunner = MAX_RATE_PER_RUNNER } = options;
  const { maxRate, concurrency, regions: given } = validate(options);
  const regions = given.filter(isHint);
  if (regions.length < given.length) throw new Error("Invalid regions: Cloudflare has no regions of AWS");
  if (concurrency !== undefined) {
    if (concurrency < regions.length) throw new Error(`Invalid concurrency: expected at least ${regions.length}, one for each region`);
    return { regions, runners: Math.ceil(concurrency / regions.length / MAX_IN_FLIGHT) };
  }
  if (ratePerRunner > MAX_RATE_PER_RUNNER) throw new Error(`Invalid ratePerRunner: expected at most ${MAX_RATE_PER_RUNNER} on Cloudflare`);
  return { regions, runners: Math.max(1, Math.ceil(maxRate / regions.length / ratePerRunner)) };
}

/**
 * Leads a run on the runners in Cloudflare: starts them, reads what they measured, and ends the run. `poll` throws
 * when the runners cannot be reached; the run goes on, and the next poll picks it up.
 */
export async function lead(ask: Ask, id: string, place: Placement, options: Options, scenario: string, values: Record<string, unknown> = {}) {
  const { stages, concurrency, durationMs, timeoutMs } = validate(options);
  const started = await ask<Started>({ ask: "start", scenario, values, stages, concurrency, durationMs, timeoutMs }).catch(async (error) => {
    // Without an answer, the runners may have started.
    await ask({ ask: "stop" }).catch(() => undefined);
    throw error;
  });
  // The clock of this computer may differ from that of the Worker.
  const startedAt = Date.now() + started.startedAt - started.now;
  const stopAt = startedAt + durationMs;
  const series: Point[] = [];
  let measured: Measured = { elapsedMs: 0, stats: stats() };
  let ending: { state: "done" | "aborted" | "stopped"; at: number; reason?: string } | undefined;
  let final: RunStatus | undefined;
  let failures = 0;

  function status(byRegion: Stats[], at = Date.now()): RunStatus {
    const elapsedMs = Math.max(0, Math.min(stopAt, at) - startedAt);
    const all = stats();
    const regions = place.regions.map((region, i) => {
      const recorded = byRegion[i] ?? stats();
      add(all, recorded);
      return { region, runners: place.runners, ...totals(recorded, elapsedMs) };
    });
    return {
      id, state: ending?.state ?? "running", reason: ending?.reason, options, startedAt, elapsedMs,
      total: totals(all, elapsedMs), distribution: distribution(all.latency), regions, endpoints: endpoints(all), stages: stagesOf(all, stageTexts(options)),
    };
  }

  /** Adds a point to the series when enough time has passed since the last one. */
  function measure(byRegion: Stats[], elapsedMs: number, interval: number) {
    // A poll comes a little early or late.
    if (elapsedMs - measured.elapsedMs < 0.9 * interval) return;
    const now = { elapsedMs, stats: stats() };
    for (const recorded of byRegion) add(now.stats, recorded);
    series.push(point(now, measured));
    measured = now;
  }

  async function finish(state: "done" | "aborted" | "stopped", reason?: string) {
    ending ??= { state, at: stopAt, reason };
    const byRegion = (await ask<Readings>({ ask: "stop" })).regions.map(fromWire);
    // A run that ends early lasts until its runners have stopped: they send until then.
    if (state !== "done") ending.at = Date.now();
    const ended = status(byRegion, ending.at);
    measure(byRegion, ended.elapsedMs, 500);
    return final = ended;
  }

  async function next(stop: boolean) {
    if (final) return final;
    if (ending) return finish(ending.state);
    if (stop) return finish("stopped");
    if (Date.now() >= stopAt) {
      const closed = await ask<Readings>({ ask: "close" });
      // Every request ends by its timeout, so the slow ones are in the result too.
      return !closed.pending || Date.now() >= stopAt + timeoutMs + DRAIN_MS ? finish("done") : status(closed.regions.map(fromWire));
    }
    const reading = await ask<Readings>({ ask: "read" });
    const byRegion = reading.regions.map(fromWire);
    const current = status(byRegion);
    if (reading.unwatched) return finish("aborted", "The runners stopped because this computer did not reach them for a minute");
    measure(byRegion, current.elapsedMs, seriesInterval(durationMs));
    const limit = options.abortOnErrorRate;
    return limit !== undefined && attempts(current.total) >= MIN_REQUESTS && errorRate(current.total) > limit
      ? finish("aborted", `error rate ${errorRate(current.total)} > ${limit}`) : current;
  }

  return { status: status([]), poll: next, series: async () => series };
}
