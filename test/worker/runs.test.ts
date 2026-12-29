import { runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import type { Overrides, RunnersRequest, RunStatus } from "../../src/protocol";
import config from "./fixtures/config";
import { lead, placement, type Ask } from "../../src/cli/lead";
import { runOptions } from "../../src/worker/options";
import worker, { type Env } from "../../src/worker/index";
import { iterationsBefore, Runner, UNWATCHED_MS } from "../../src/worker/runner";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv { TARGET: Fetcher }
  }
}
type WorkerEnv = Env;

const headers = { Authorization: "Bearer local-test-token" };
const post = (id: string, body: unknown, deploy = "this-deploy") =>
  SELF.fetch(`https://worker.test/deploys/${deploy}/runs/${id}`, { method: "POST", headers, body: JSON.stringify(body) });

function scenarioOf(name: string) {
  const found = config.scenarios[name];
  if (!found) throw new Error(`No scenario ${name}`);
  return found;
}

type Led = Awaited<ReturnType<typeof lead>> & { id: string };

/** Leads a run as the CLI does, through the Worker. */
async function start(overrides?: Overrides, mode = "ok", scenario = "main", values?: Record<string, unknown>): Promise<Led> {
  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: mode });
  const options = runOptions(scenarioOf(scenario), overrides);
  const place = placement(options);
  const id = crypto.randomUUID();
  const ask: Ask = async (request) => {
    const response = await post(id, { ...place, ...request });
    if (!response.ok) throw new Error(`${request.ask}: HTTP ${response.status} ${await response.text()}`);
    return response.json();
  };
  expect(await ask({ ask: "version" })).toEqual({ ready: true });
  return { ...await lead(ask, id, place, options, scenario, values), id };
}

async function finished(run: Led, state: RunStatus["state"]) {
  let current = run.status;
  await expect.poll(async () => {
    current = await run.poll(false);
    return current.state;
  }, { timeout: 6_000, interval: 150 }).toBe(state);
  return current;
}

it("requires the configured bearer token", async () => {
  const url = `https://worker.test/deploys/this-deploy/runs/${crypto.randomUUID()}`;
  expect((await SELF.fetch(url, { method: "POST" })).status).toBe(401);
  expect((await SELF.fetch(url, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await worker.fetch(new Request(url, { headers }), { ...env, EDGELOAD_TOKEN: "" })).status).toBe(401);
});

it("says which deploy it is, only with the token", async () => {
  expect((await SELF.fetch("https://worker.test/health")).status).toBe(401);
  expect(await (await SELF.fetch("https://worker.test/health", { headers })).text()).toBe("this-deploy");
});

it("rejects invalid overrides before creating a run", () => {
  for (const overrides of [{ rate: 0 }, { duration: "soon" }, { regions: ["unknown" as never] }, { abortOnErrorRate: 2 }, { ratePerRunner: 0 }, { ratePerRunner: 51 }]) {
    expect(() => placement(runOptions(scenarioOf("main"), overrides))).toThrow();
  }
});

it("rejects a request that the runners cannot follow", async () => {
  const start = { ask: "start", regions: ["wnam"], runners: 1, scenario: "main", values: {}, stages: [{ rate: 1, durationMs: 1_000 }], durationMs: 1_000, timeoutMs: 1_000 } satisfies RunnersRequest;
  const invalid = [
    { ...start, scenario: "missing" }, { ...start, scenario: "toString" }, { ...start, values: "token" }, { ...start, regions: ["unknown"] },
    { ...start, runners: 0 }, { ...start, runners: 2_000 }, { ...start, stages: [] }, { ...start, stages: [{ rate: -1, durationMs: 1_000 }] },
    { ...start, timeoutMs: 0 }, { ...start, ask: "delete" }, "start",
  ];
  for (const body of invalid) expect((await post(crypto.randomUUID(), body)).status).toBe(400);
  expect((await post("not-an-id", start)).status).toBe(404);
});

it("paces a short run and freezes its final totals", async () => {
  const run = await start();
  expect(run.status.state).toBe("running");
  const done = await finished(run, "done");
  expect(done.total.requests).toBeGreaterThanOrEqual(36);
  expect(done.total.requests).toBeLessThanOrEqual(40);
  expect(done.total.iterations + done.total.droppedIterations).toBeLessThanOrEqual(40);
  expect(done.total.latencyMs?.p95).toBeGreaterThanOrEqual(0);
  expect(done.total.errors).toEqual({});
  expect(done.regions[0]?.requests).toBe(done.total.requests);
  expect(await run.poll(false)).toEqual(done);
}, 8_000);

it("starts at the time set, and counts what a late runner missed", async () => {
  const runner = env.RUNNER.get(env.RUNNER.newUniqueId());
  const now = Date.now();
  const config = { scenario: "main", values: {}, stages: [{ rate: 10, durationMs: 3_000 }], phase: 0, startAt: now - 1_000, stopAt: now + 2_000, timeoutMs: 100 };
  await runner.start(config);
  try {
    await expect.poll(async () => (await runner.snapshot()).stats.iterations).toBeGreaterThan(0);
    expect((await runner.snapshot()).stats.droppedIterations).toBeGreaterThanOrEqual(10);
  } finally {
    await runner.stop();
  }
  const early = env.RUNNER.get(env.RUNNER.newUniqueId());
  // Far enough ahead that a slow computer also reads the runner before its start.
  const startAt = Date.now() + 2_000;
  await early.start({ ...config, startAt, stopAt: startAt + 2_000 });
  try {
    await scheduler.wait(250);
    expect((await early.snapshot()).stats).toMatchObject({ iterations: 0, droppedIterations: 0 });
    await expect.poll(async () => (await early.snapshot()).stats.iterations, { timeout: 5_000 }).toBeGreaterThan(0);
    expect((await early.snapshot()).stats.droppedIterations).toBe(0);
  } finally {
    await early.stop();
  }
});

it("aborts above the threshold once enough requests have completed", async () => {
  const run = await start({ rate: 70, duration: "20s", abortOnErrorRate: 0.05 }, "error");
  const done = await finished(run, "aborted");
  expect(done.total.requests).toBeGreaterThanOrEqual(100);
  expect(done.total.errors.status_5xx).toBe(done.total.requests);
  expect(done.regions[0]?.runners).toBe(2);
  expect(done.reason).toBe("error rate 1 > 0.05");
}, 8_000);

it("divides the rate among more runners when ratePerRunner is lower", async () => {
  const run = await start({ rate: 20, duration: "700ms", ratePerRunner: 5 });
  const done = await finished(run, "done");
  expect(done.regions[0]?.runners).toBe(4);
}, 8_000);

it("keeps the total rate when each runner starts less than one iteration", async () => {
  const runners = 21;
  const total = (tick: number) => Array.from({ length: runners }, (_, i) => iterationsBefore(tick, [{ rate: 10 / runners, durationMs: 60_000 }], i / runners))
    .reduce((a, b) => a + b, 0);
  // 10 per second is one per 100 ms tick.
  for (const tick of [0, 1, 7, 20, 100]) expect(Math.abs(total(tick) - tick)).toBeLessThanOrEqual(1);

  const run = await start({ rate: 10, duration: "2s", ratePerRunner: 0.5, regions: ["wnam", "weur", "apac"] });
  const done = await finished(run, "done");
  expect(done.regions[0]?.runners).toBe(7);
  // Every iteration that was due counts, also the last one before the end.
  expect(done.total.iterations + done.total.droppedIterations).toBe(20);
  for (const region of done.regions) expect(region.iterations).toBeGreaterThan(0);
}, 8_000);

it("passes only the listed secrets to the scenario", async () => {
  const run = await start({ duration: "500ms" }, "key");
  const done = await finished(run, "done");
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("says whether the Worker and every runner have the version", async () => {
  const id = crypto.randomUUID();
  const ask = { ask: "version", regions: ["wnam"], runners: 2 };
  expect((await post(id, ask, "next-deploy")).status).toBe(404);
  const version = vi.spyOn(Runner.prototype, "version").mockReturnValueOnce("previous-deploy");
  expect(await (await post(id, ask)).json()).toEqual({ ready: false });
  version.mockRestore();
  expect(await (await post(id, ask)).json()).toEqual({ ready: true });
});

it("stops all runners, which forget the run later", async () => {
  const run = await start({ duration: "20s" });
  await expect.poll(async () => (await run.poll(false)).total.requests).toBeGreaterThan(0);
  const stopped = await run.poll(true);
  expect(stopped.state).toBe("stopped");
  expect(stopped.elapsedMs).toBeLessThan(20_000);
  await scheduler.wait(250);
  expect(await run.poll(false)).toEqual(stopped);
  expect(await run.poll(true)).toEqual(stopped);
  const runner = env.RUNNER.getByName(`${run.id}:wnam:0`);
  expect((await runner.snapshot()).stats.requests).toBe(stopped.total.requests);
  await runDurableObjectAlarm(runner);
  expect((await runner.snapshot()).stats.requests).toBe(0);
  expect(await runInDurableObject(runner, async (_, state) => (await state.storage.list()).size)).toBe(0);
});

it("stops when nothing has asked for a minute", async () => {
  const run = await start({ duration: "20s" });
  const runner = env.RUNNER.getByName(`${run.id}:wnam:0`);
  await expect.poll(async () => (await run.poll(false)).total.requests).toBeGreaterThan(0);
  const real = Date.now.bind(Date);
  const now = vi.spyOn(Date, "now").mockImplementation(() => real() + UNWATCHED_MS);
  await scheduler.wait(400);
  now.mockRestore();
  expect((await runner.snapshot()).unwatched).toBe(true);
  const ended = await run.poll(false);
  expect(ended).toMatchObject({ state: "aborted", reason: "The runners stopped because this computer did not reach them for a minute" });
});

it("records host_not_allowed without reaching the outbound target for that host", async () => {
  // The blocked request is the second one of an iteration, so the run lasts until the first has its response.
  const run = await start({ duration: "20s" }, "blocked");
  await expect.poll(async () => (await run.poll(false)).total.errors.host_not_allowed ?? 0, { timeout: 6_000, interval: 150 }).toBeGreaterThan(0);
  const { errors, latencyMs } = (await run.poll(true)).total;
  expect(Object.keys(errors)).toEqual(["host_not_allowed"]);
  expect(latencyMs).not.toBeNull();
}, 8_000);

it("does not follow redirects to an unlisted host", async () => {
  const run = await start({ duration: "500ms" }, "redirect");
  const done = await finished(run, "done");
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("drops iterations that would exceed the in-flight limit", async () => {
  const run = await start({ rate: 50, duration: "700ms" }, "slow");
  const done = await finished(run, "done");
  expect(done.total.droppedIterations).toBeGreaterThan(0);
  expect(done.total.iterations + done.total.droppedIterations).toBeLessThanOrEqual(35);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("records the course of a run", async () => {
  const run = await start({ duration: "3s" });
  expect(await run.series()).toEqual([]);
  await finished(run, "done");
  const series = await run.series();
  expect(series.length).toBeGreaterThan(0);
  expect(series.at(-1)?.elapsedMs).toBe(3_000);
}, 8_000);

it("sends a GET request to the url of a scenario", async () => {
  const done = await finished(await start(undefined, "ok", "url"), "done");
  expect(done.options).toEqual({ rate: 20, duration: "1s", regions: ["wnam"] });
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("passes what setup returned to the scenario and forgets it after the run", async () => {
  const run = await start(undefined, "key", "login", { token: "secret-value" });
  const { id } = run;
  const done = await finished(run, "done");
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
  const stored = await runInDurableObject(env.RUNNER.getByName(`${id}:wnam:0`), (_, state) => state.storage.get("progress"));
  expect(JSON.stringify(stored)).not.toContain("secret-value");
}, 8_000);

it("runs the stages one after another and checks what must pass", async () => {
  const before = (tick: number) => iterationsBefore(tick, [{ rate: 10, durationMs: 1_000 }, { rate: 50, durationMs: 1_000 }], 0);
  expect([5, 10, 11, 20, 30].map(before)).toEqual([5, 10, 15, 60, 60]);

  expect(() => runOptions(scenarioOf("stages"), { rate: 5 })).toThrow("Give both --rate and --duration");
  const done = await finished(await start(undefined, "slow", "stages"), "done");
  expect(done.total.iterations + done.total.droppedIterations).toBeGreaterThan(20);
  expect(done.options).toMatchObject({ pass: { p95: "100ms" } });
}, 8_000);

it("raises the load and checks the responses", async () => {
  const done = await finished(await start(undefined, "ok", "checked"), "done");
  const { requests, iterations, droppedIterations } = done.total;
  expect(iterations + droppedIterations).toBe(10);
  expect(done.total.errors).toEqual({ check_failed: requests });
  expect(done.endpoints).toMatchObject([{ name: "GET /", requests, errors: { check_failed: requests } }]);
}, 8_000);

it("does not count the pauses of a scenario against the requests a runner can have in flight", async () => {
  const done = await finished(await start(undefined, "ok", "pauses"), "done");
  expect(done.regions[0]?.runners).toBe(1);
  // A busy computer may miss a tick or two of 4 iterations. With only 6 iterations open at a time, most would be dropped.
  expect(done.total.droppedIterations).toBeLessThanOrEqual(8);
  expect(done.total.iterations + done.total.droppedIterations).toBeGreaterThanOrEqual(36);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("keeps a number of iterations going at a time with concurrency", async () => {
  expect(() => placement({ concurrency: 2, duration: "1s" })).toThrow("expected at least 3, one for each region");
  expect(placement({ concurrency: 50, duration: "1s" })).toEqual({ regions: ["wnam", "weur", "apac"], runners: 3 });
  const done = await finished(await start(undefined, "slow", "full"), "done");
  expect(done.regions[0]?.runners).toBe(2);
  // Each of the 8 gets an answer after 0.3 seconds, and starts again until the end.
  expect(done.total.requests).toBeGreaterThanOrEqual(16);
  expect(done.total.requests).toBeLessThanOrEqual(32);
  expect(done.total).toMatchObject({ iterations: done.total.requests, droppedIterations: 0, errors: {} });
  expect((await post(crypto.randomUUID(), { ask: "start", regions: ["wnam"], runners: 2, scenario: "full", values: {}, stages: [], concurrency: 1, durationMs: 1_000, timeoutMs: 1_000 })).status).toBe(400);
}, 8_000);

it("waits for the responses that are still due at the end", async () => {
  const run = await start({ rate: 5, duration: "1s" }, "slower");
  const done = await finished(run, "done");
  expect(done.elapsedMs).toBe(1_000);
  expect(done.total.requests).toBe(done.total.iterations);
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.latencyMs?.max).toBeGreaterThan(700);
}, 8_000);

it("keeps what it measured when a runner restarts, and says so", async () => {
  const run = await start({ rate: 20, duration: "5s" });
  const runner = () => env.RUNNER.getByName(`${run.id}:wnam:0`);
  await scheduler.wait(3_200);
  await runInDurableObject(runner(), (_: Runner, state) => state.abort("restart")).catch(() => undefined);
  const done = await finished(run, "done");
  expect(done.total.restarts).toBe(1);
  // The runner saves 2 seconds after it got ready, which is 0.3 seconds before the first request.
  expect(done.total.requests).toBeGreaterThanOrEqual(33);
  expect(done.total.droppedIterations).toBeGreaterThan(0);
  expect(done.total.iterations + done.total.droppedIterations).toBeGreaterThanOrEqual(95);
}, 12_000);
