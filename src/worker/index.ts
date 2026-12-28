import config from "edgeload-config";
import type { Placement, Readings, Ready, RunnersRequest, StartRunners, Started, WorkerVars } from "../protocol";
import { portion, share } from "./iteration";
import { isHint } from "./options";
import type { Reading, Runner } from "./runner";
import { add, stats, toWire } from "./stats";

export { Runner } from "./runner";

export interface Env extends WorkerVars {
  RUNNER: DurableObjectNamespace<Runner>;
}

/** Runners asked at a time: Cloudflare allows 6 simultaneous connections. */
const BATCH_SIZE = 6;
/** Time for a batch of runners to get ready, so that all of them start at the same moment. */
const BATCH_START_MS = 300;
const MAX_RUNNERS = 1_000;

async function authorized(header: string | null, token: string | undefined) {
  if (!header || !token) return false;
  const encoder = new TextEncoder();
  const digest = (value: string) => crypto.subtle.digest("SHA-256", encoder.encode(value));
  const [expected, supplied] = await Promise.all([digest(`Bearer ${token}`), digest(header)]);
  return crypto.subtle.timingSafeEqual(expected, supplied);
}

class Invalid extends Error {}

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

function check(body: unknown): RunnersRequest {
  if (!isObject(body)) throw new Invalid("Invalid request");
  const { regions, runners, ask } = body;
  if (!Array.isArray(regions) || !regions.length || !regions.every(isHint) || new Set(regions).size !== regions.length) throw new Invalid("Invalid regions");
  if (!Number.isSafeInteger(runners) || Number(runners) < 1 || Number(runners) * regions.length > MAX_RUNNERS) {
    throw new Invalid(`Invalid runners: expected at most ${MAX_RUNNERS} in all`);
  }
  if (ask === "start") {
    const { scenario, values, stages, concurrency, durationMs, timeoutMs } = body;
    if (typeof scenario !== "string" || !Object.hasOwn(config.scenarios, scenario)) throw new Invalid("Unknown scenario");
    if (!isObject(values)) throw new Invalid("Invalid values: expected setup to return an object");
    const positive = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0;
    const rate = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
    if (!Array.isArray(stages) || !stages.every((stage) =>
      isObject(stage) && rate(stage.rate) && (stage.rampTo === undefined || rate(stage.rampTo)) && positive(stage.durationMs))) throw new Invalid("Invalid stages");
    if (concurrency === undefined ? !stages.length : !Number.isSafeInteger(concurrency) || Number(concurrency) < regions.length * Number(runners)) {
      throw new Invalid("Invalid load: expected stages, or a concurrency of at least one for each runner");
    }
    if (!positive(durationMs) || !positive(timeoutMs)) throw new Invalid("Invalid duration or timeout");
  } else if (ask !== "version" && ask !== "read" && ask !== "close" && ask !== "stop") throw new Invalid("Invalid request");
  // Checked field by field above.
  return body as unknown as RunnersRequest;
}

/** Asks every runner of the run, a few at a time. Each run has runners of its own, placed by the hint of their region. */
async function fanOut<T>(env: Env, id: string, { regions, runners }: Placement, call: (runner: DurableObjectStub<Runner>, region: number, i: number) => Promise<T>) {
  const failures: unknown[] = [];
  const result: T[] = [];
  const count = regions.length * runners;
  for (let i = 0; i < count; i += BATCH_SIZE) {
    const settled = await Promise.allSettled(Array.from({ length: Math.min(BATCH_SIZE, count - i) }, (_, j) => {
      const region = Math.floor((i + j) / runners);
      const runner = (i + j) % runners;
      const hint = regions[region];
      return call(env.RUNNER.get(env.RUNNER.idFromName(`${id}:${hint}:${runner}`), { locationHint: hint }), region, runner);
    }));
    for (const item of settled) {
      if (item.status === "rejected") failures.push(item.reason);
      else result.push(item.value);
    }
  }
  // The errors of an AggregateError are not in the logs.
  if (failures.length) throw new AggregateError(failures, `Could not reach ${failures.length} of ${count} runners: ${failures[0]}`);
  return result;
}

/** What the runners measured, added up by region as it arrives: that of all runners at once may not fit in the memory. */
async function read(env: Env, id: string, placement: Placement, ask: (runner: DurableObjectStub<Runner>) => Promise<Reading>): Promise<Readings> {
  const byRegion = placement.regions.map(stats);
  let pending = false;
  let unwatched = false;
  await fanOut(env, id, placement, async (runner, region) => {
    const reading = await ask(runner);
    const sum = byRegion[region];
    if (sum) add(sum, reading.stats);
    pending ||= reading.pending > 0;
    unwatched ||= reading.unwatched;
  });
  return { regions: byRegion.map(toWire), pending, unwatched };
}

async function start(env: Env, id: string, placement: Placement, { scenario, values, stages, concurrency, durationMs, timeoutMs }: StartRunners): Promise<Started> {
  const count = placement.regions.length * placement.runners;
  const startedAt = Date.now() + BATCH_START_MS * Math.ceil(count / BATCH_SIZE);
  try {
    await fanOut(env, id, placement, (runner, region, i) => runner.start({
      scenario, values, timeoutMs,
      stages: share(stages, count), startAt: startedAt, stopAt: startedAt + durationMs,
      phase: (i * placement.regions.length + region) / count,
      ...(concurrency !== undefined && { concurrency: portion(concurrency, count, i * placement.regions.length + region) }),
    }));
  } catch (error) {
    await fanOut(env, id, placement, (runner) => runner.stop()).catch(() => undefined);
    throw error;
  }
  return { startedAt, now: Date.now() };
}

/**
 * A deploy arrives in each region at a different time: a runner that starts too early is missing, or restarts
 * during the run when its version is replaced.
 */
async function ready(env: Env, id: string, placement: Placement): Promise<Ready> {
  const versions = await fanOut(env, id, placement, (runner) => runner.version()).catch((error) => {
    console.warn("Not every region has the Worker yet", error);
    return [undefined];
  });
  return { ready: versions.every((version) => version === env.DEPLOYED) };
}

function answer(env: Env, id: string, request: RunnersRequest): Promise<Ready | Started | Readings> {
  switch (request.ask) {
    case "version": return ready(env, id, request);
    case "start": return start(env, id, request, request);
    case "read": return read(env, id, request, (runner) => runner.snapshot());
    case "close": return read(env, id, request, (runner) => runner.close());
    case "stop": return read(env, id, request, (runner) => runner.stop());
  }
}

export default {
  async fetch(request: Request, env: Env) {
    if (!await authorized(request.headers.get("Authorization"), env.EDGELOAD_TOKEN)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const { pathname } = new URL(request.url);
    if (pathname === "/health") return new Response(env.DEPLOYED ?? "");
    const [, deployed, id] = /^\/deploys\/([^/]+)\/runs\/([0-9a-f-]{36})$/.exec(pathname) ?? [];
    if (!id || deployed !== env.DEPLOYED || request.method !== "POST") return new Response("Not found", { status: 404 });
    try {
      return Response.json(await answer(env, id, check(await request.json().catch(() => undefined))));
    } catch (error) {
      if (error instanceof Invalid) return Response.json({ error: error.message }, { status: 400 });
      console.error("Could not reach the runners", error);
      return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 502 });
    }
  },
} satisfies ExportedHandler<Env>;
