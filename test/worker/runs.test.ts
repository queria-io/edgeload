import { runInDurableObject, SELF } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import type { Overrides, RunStatus } from "../../src/protocol";
import worker from "../../src/worker/index";
import type { Env } from "../../src/worker/coordinator";
import { iterationsBefore, Runner } from "../../src/worker/runner";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv { TARGET: Fetcher }
  }
}
type WorkerEnv = Env;

const headers = { Authorization: "Bearer local-test-token" };

async function start(overrides?: Overrides, mode = "ok") {
  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: mode });
  const response = await SELF.fetch("https://worker.test/deploys/this-deploy/runs", {
    method: "POST", headers, body: JSON.stringify({ scenario: "main", overrides }),
  });
  expect(response.status).toBe(201);
  return response.json<RunStatus>();
}

async function status(id: string, method = "GET") {
  const response = await SELF.fetch(`https://worker.test/runs/${id}`, { method, headers });
  expect(response.status).toBe(200);
  return response.json<RunStatus>();
}

async function finished(id: string, state: RunStatus["state"]) {
  let current = await status(id);
  await expect.poll(async () => {
    current = await status(id);
    return current.state;
  }, { timeout: 6_000, interval: 150 }).toBe(state);
  return current;
}

it("requires the configured bearer token", async () => {
  const url = "https://worker.test/deploys/this-deploy/runs";
  expect((await SELF.fetch(url, { method: "POST" })).status).toBe(401);
  expect((await SELF.fetch(url, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await worker.fetch(new Request(url, { headers }), { ...env, EDGELOAD_TOKEN: "" })).status).toBe(401);
});

it("says which deploy it is, only with the token", async () => {
  expect((await SELF.fetch("https://worker.test/health")).status).toBe(401);
  expect(await (await SELF.fetch("https://worker.test/health", { headers })).text()).toBe("this-deploy");
});

it("rejects invalid overrides before creating a run", async () => {
  for (const overrides of [{ rate: 0 }, { duration: "soon" }, { regions: ["unknown"] }, { abortOnErrorRate: 2 }, { ratePerRunner: 0 }, { ratePerRunner: 51 }]) {
    const response = await SELF.fetch("https://worker.test/deploys/this-deploy/runs", {
      method: "POST", headers, body: JSON.stringify({ scenario: "main", overrides }),
    });
    expect(response.status).toBe(400);
  }
});

it("paces a short run and freezes its final totals", async () => {
  const run = await start();
  expect(run.state).toBe("running");
  const done = await finished(run.id, "done");
  expect(done.total.requests).toBeGreaterThanOrEqual(36);
  expect(done.total.requests).toBeLessThanOrEqual(40);
  expect(done.total.iterations + done.total.droppedIterations).toBeLessThanOrEqual(40);
  expect(done.total.latencyMs?.p95).toBeGreaterThanOrEqual(0);
  expect(done.total.errors).toEqual({});
  expect(done.regions[0]?.requests).toBe(done.total.requests);
  expect(await status(run.id)).toEqual(done);
}, 8_000);

it("starts at the time set, and counts what a late runner missed", async () => {
  const runner = env.RUNNER.get(env.RUNNER.newUniqueId());
  const now = Date.now();
  const config = { scenario: "main", values: {}, stages: [{ rate: 10, durationMs: 3_000 }], phase: 0, startAt: now - 1_000, stopAt: now + 2_000, timeoutMs: 100 };
  await runner.start(config);
  try {
    await expect.poll(async () => (await runner.snapshot()).iterations).toBeGreaterThan(0);
    expect((await runner.snapshot()).droppedIterations).toBeGreaterThanOrEqual(10);
  } finally {
    await runner.stop();
  }
  const early = env.RUNNER.get(env.RUNNER.newUniqueId());
  const startAt = Date.now() + 500;
  await early.start({ ...config, startAt, stopAt: startAt + 2_000 });
  try {
    await scheduler.wait(250);
    expect(await early.snapshot()).toMatchObject({ iterations: 0, droppedIterations: 0 });
    await expect.poll(async () => (await early.snapshot()).iterations).toBeGreaterThan(0);
    expect((await early.snapshot()).droppedIterations).toBe(0);
  } finally {
    await early.stop();
  }
});

it("aborts above the threshold once enough requests have completed", async () => {
  const run = await start({ rate: 70, duration: "20s", abortOnErrorRate: 0.05 }, "error");
  const done = await finished(run.id, "aborted");
  expect(done.total.requests).toBeGreaterThanOrEqual(100);
  expect(done.total.errors.status_5xx).toBe(done.total.requests);
  expect(done.regions[0]?.runners).toBe(2);
  expect(done.reason).toBe("error rate 1 > 0.05");
}, 8_000);

it("divides the rate among more runners when ratePerRunner is lower", async () => {
  const run = await start({ rate: 20, duration: "700ms", ratePerRunner: 5 });
  const done = await finished(run.id, "done");
  expect(done.regions[0]?.runners).toBe(4);
}, 8_000);

it("keeps the total rate when each runner starts less than one iteration", async () => {
  const runners = 21;
  const total = (tick: number) => Array.from({ length: runners }, (_, i) => iterationsBefore(tick, [{ rate: 10 / runners, durationMs: 60_000 }], i / runners))
    .reduce((a, b) => a + b, 0);
  // 10 per second is one per 100 ms tick.
  for (const tick of [0, 1, 7, 20, 100]) expect(Math.abs(total(tick) - tick)).toBeLessThanOrEqual(1);

  const run = await start({ rate: 10, duration: "2s", ratePerRunner: 0.5, regions: ["wnam", "weur", "apac"] });
  const done = await finished(run.id, "done");
  expect(done.regions[0]?.runners).toBe(7);
  // Every iteration that was due counts, also the last one before the end.
  expect(done.total.iterations + done.total.droppedIterations).toBe(20);
  for (const region of done.regions) expect(region.iterations).toBeGreaterThan(0);
}, 8_000);

it("passes only the listed secrets to the scenario", async () => {
  const run = await start({ duration: "500ms" }, "key");
  const done = await finished(run.id, "done");
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("starts nothing before the coordinator and every runner have the version of the Worker", async () => {
  const elsewhere = await SELF.fetch("https://worker.test/deploys/next-deploy/runs", { method: "POST", headers, body: JSON.stringify({ scenario: "main" }) });
  expect(elsewhere.status).toBe(404);
  const options = { rate: 20, duration: "1s", regions: ["wnam" as const] };
  const id = crypto.randomUUID();
  const coordinator = env.COORDINATOR.getByName(id);
  expect(await coordinator.prepare(id, options, "next-deploy")).toBe(false);
  const version = vi.spyOn(Runner.prototype, "version").mockReturnValue("previous-deploy");
  const prepared = coordinator.prepare(id, options, "this-deploy");
  expect(await Promise.race([prepared, scheduler.wait(800).then(() => "waiting")])).toBe("waiting");
  version.mockRestore();
  expect(await prepared).toBe(true);
}, 8_000);

it("stops all runners via DELETE", async () => {
  const run = await start({ duration: "20s" });
  const stopped = await status(run.id, "DELETE");
  expect(stopped.state).toBe("stopped");
  expect(stopped.elapsedMs).toBeLessThan(20_000);
  await scheduler.wait(250);
  expect(await status(run.id)).toEqual(stopped);
  expect(await status(run.id, "DELETE")).toEqual(stopped);
});

it("records host_not_allowed without reaching the outbound target for that host", async () => {
  // The blocked request is the second one of an iteration, so the run lasts until the first has its response.
  const run = await start({ duration: "20s" }, "blocked");
  await expect.poll(async () => (await status(run.id)).total.errors.host_not_allowed ?? 0, { timeout: 6_000, interval: 150 }).toBeGreaterThan(0);
  const { errors, latencyMs } = (await status(run.id, "DELETE")).total;
  expect(Object.keys(errors)).toEqual(["host_not_allowed"]);
  expect(latencyMs).not.toBeNull();
}, 8_000);

it("does not follow redirects to an unlisted host", async () => {
  const run = await start({ duration: "500ms" }, "redirect");
  const done = await finished(run.id, "done");
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("drops iterations that would exceed the in-flight limit", async () => {
  const run = await start({ rate: 50, duration: "700ms" }, "slow");
  const done = await finished(run.id, "done");
  expect(done.total.droppedIterations).toBeGreaterThan(0);
  expect(done.total.iterations + done.total.droppedIterations).toBeLessThanOrEqual(35);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("shares the result of a finished run by its link only", async () => {
  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: "ok" });
  const begin = async (note: string) => {
    const response = await SELF.fetch("https://worker.test/deploys/this-deploy/runs", {
      method: "POST", headers, body: JSON.stringify({ scenario: "main", title: "<b>search</b>", note, overrides: { duration: "3s" } }),
    });
    return response.json<RunStatus>();
  };
  const first = await begin("before");
  const page = (id: string) => SELF.fetch(`https://worker.test/r/${id}`);
  expect((await page(first.id)).status).toBe(404);
  await finished(first.id, "done");
  const second = await begin("after");
  await finished(second.id, "done");

  const response = await page(second.id);
  expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
  const body = await response.text();
  expect(body).toContain("&#60;b&#62;search&#60;/b&#62;");
  expect(body).not.toContain("<b>search");
  expect(body).toContain("Response time during the test");
  expect(body).toMatch(/than the previous run|the same as the previous run/);
  expect(body).toContain(`href="${first.id}"`);
  expect(body).toContain("before");
  expect(await (await page(first.id)).text()).not.toContain("previous run");

  const forAi = await SELF.fetch(`https://worker.test/r/${second.id}`, { headers: { Accept: "text/markdown, */*" } });
  expect(forAi.headers.get("Content-Type")).toContain("text/markdown");
  const text = await forAi.text();
  expect(text).toContain("# Load test of \\<b\\>search\\</b\\>");
  expect(text).toMatch(/\| p95 \(ms\) \| [\d.,]+ \| [\d.,]+ \|/);
  expect(text).toContain(`https://worker.test/r/${first.id}.md`);
  expect(await (await page(`${second.id}.json`)).json()).toMatchObject({ note: "after", status: { id: second.id } });
  expect((await page(crypto.randomUUID())).status).toBe(404);
  expect((await SELF.fetch(`https://worker.test/runs/${second.id}`)).status).toBe(401);
}, 15_000);

it("shows the scenarios of one command on one page, in order", async () => {
  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: "ok" });
  const sequence = crypto.randomUUID();
  const begin = (body: object) => SELF.fetch("https://worker.test/deploys/this-deploy/runs", {
    method: "POST", headers, body: JSON.stringify({ sequence, overrides: { duration: "1s" }, ...body }),
  });
  expect((await begin({ scenario: "missing" })).status).toBe(400);
  expect((await begin({ scenario: "toString" })).status).toBe(400);
  expect((await begin({ scenario: "main", sequence: "guessable" })).status).toBe(400);
  const ids: string[] = [];
  for (const scenario of ["main", "broken"]) {
    const { id } = await (await begin({ scenario, title: scenario })).json<RunStatus>();
    await finished(id, "done");
    ids.push(id);
  }
  const page = async (id: string) => (await SELF.fetch(`https://worker.test/r/${id}`)).text();
  const body = await page(sequence);
  expect(body).toContain("1 of 2 scenarios ended without a failure");
  expect(body.indexOf(`href="${ids[0]}"`)).toBeGreaterThan(0);
  expect(body.indexOf(`href="${ids[1]}"`)).toBeGreaterThan(body.indexOf(`href="${ids[0]}"`));
  expect(await page(ids[0] ?? "")).toContain(`href="${sequence}"`);
  expect(await page(`${sequence}.md`)).toMatch(/\| main \| ok \|.*\n\| broken \| failed \|/);
}, 12_000);

it("sends a GET request to the url of a scenario", async () => {
  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: "ok" });
  const response = await SELF.fetch("https://worker.test/deploys/this-deploy/runs", { method: "POST", headers, body: JSON.stringify({ scenario: "url" }) });
  const done = await finished((await response.json<RunStatus>()).id, "done");
  expect(done.options).toEqual({ rate: 20, duration: "1s", regions: ["wnam"] });
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("passes what setup returned to the scenario and forgets it after the run", async () => {
  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: "key" });
  const begin = (values?: unknown) => SELF.fetch("https://worker.test/deploys/this-deploy/runs", { method: "POST", headers, body: JSON.stringify({ scenario: "login", values }) });
  expect((await begin("token")).status).toBe(400);
  const { id } = await (await begin({ token: "secret-value" })).json<RunStatus>();
  const done = await finished(id, "done");
  expect(done.total.requests).toBeGreaterThan(0);
  expect(done.total.errors).toEqual({});
  const stored = await runInDurableObject(env.RUNNER.getByName(`${id}:wnam:0`), (_, state) => state.storage.get("progress"));
  expect(JSON.stringify(stored)).not.toContain("secret-value");
  expect(await (await SELF.fetch(`https://worker.test/r/${id}.json`)).text()).not.toContain("secret-value");
}, 8_000);

it("runs the stages one after another and checks what must pass", async () => {
  const before = (tick: number) => iterationsBefore(tick, [{ rate: 10, durationMs: 1_000 }, { rate: 50, durationMs: 1_000 }], 0);
  expect([5, 10, 11, 20, 30].map(before)).toEqual([5, 10, 15, 60, 60]);

  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: "slow" });
  const begin = (overrides: object) => SELF.fetch("https://worker.test/deploys/this-deploy/runs", { method: "POST", headers, body: JSON.stringify({ scenario: "stages", overrides }) });
  expect((await begin({ rate: 5 })).status).toBe(400);
  const { id } = await (await begin({})).json<RunStatus>();
  const done = await finished(id, "done");
  expect(done.total.iterations + done.total.droppedIterations).toBeGreaterThan(20);
  const page = await (await SELF.fetch(`https://worker.test/r/${id}`)).text();
  expect(page).toMatch(/<h1>p95 is [\d.]+ ms, more than 100ms<\/h1>/);
  expect(page).toContain("5/s for 1s, then 30/s for 1s");
  expect(await (await SELF.fetch(`https://worker.test/r/${id}.md`)).text()).toContain("- Criteria: p95 up to 100ms, errors up to 1%");
}, 8_000);

it("does not count the pauses of a scenario against the requests a runner can have in flight", async () => {
  await env.TARGET.fetch("https://target.test/mode", { method: "POST", body: "ok" });
  const response = await SELF.fetch("https://worker.test/deploys/this-deploy/runs", { method: "POST", headers, body: JSON.stringify({ scenario: "pauses" }) });
  const done = await finished((await response.json<RunStatus>()).id, "done");
  expect(done.regions[0]?.runners).toBe(1);
  expect(done.total.droppedIterations).toBe(0);
  expect(done.total.iterations).toBeGreaterThanOrEqual(36);
  expect(done.total.errors).toEqual({});
}, 8_000);

it("waits for the responses that are still due at the end", async () => {
  const run = await start({ rate: 5, duration: "1s" }, "slower");
  const done = await finished(run.id, "done");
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
  const done = await finished(run.id, "done");
  expect(done.total.restarts).toBe(1);
  // The runner saves 2 seconds after it got ready, which is 0.3 seconds before the first request.
  expect(done.total.requests).toBeGreaterThanOrEqual(33);
  expect(done.total.droppedIterations).toBeGreaterThan(0);
  expect(done.total.iterations + done.total.droppedIterations).toBeGreaterThanOrEqual(95);
}, 12_000);
