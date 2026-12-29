import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Scenario } from "../../src/config";
import { markdown } from "../../src/cli/markdown";
import { csv } from "../../src/cli/csv";
import { batchId, lastBatches, ofBatch, withLabels, type RunRecord } from "../../src/cli/record";
import { list, readRuns } from "../../src/cli/report";
import { local } from "../../src/cli/local";
import { runAll, type Planned } from "../../src/cli/run";

let server: Server;
let dir = "";
let origin = "";
let connections = 0;
let respond: RequestListener;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "edgeload-local-"));
  connections = 0;
  respond = (_, response) => response.end("x".repeat(5_000));
  server = createServer((request, response) => respond(request, response)).on("connection", () => { connections++; });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
  await rm(dir, { recursive: true, force: true });
});

async function run(scenarios: Record<string, Scenario>, options: Omit<Planned, "scenario"> = {}, secrets = {}) {
  vi.restoreAllMocks();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const send = local({ config: { scenarios }, hosts: ["127.0.0.1"], secrets });
  const code = await runAll(send, { dir, name: "api", setup: undefined }, Object.keys(scenarios).map((scenario) => ({ scenario, ...options })), { format: "json" });
  const runs: RunRecord[] = log.mock.calls.map(([line]) => JSON.parse(line));
  return { code, runs, first: runs[0]!, errors: error.mock.calls.flat().join("\n") };
}

it("sends the requests that are due and reuses the connections", async () => {
  const { code, first } = await run({ a: { url: `${origin}/`, rate: 50, duration: "1s" } });
  expect(code).toBe(0);
  expect(first).toMatchObject({ result: "ok", elapsedMs: 1_000, requests: 50, iterations: 50, droppedIterations: 0, errors: {}, responses: { under800ms: 50 }, regions: [{ region: "local" }] });
  expect(connections).toBeLessThan(25);
});

it("compares a run with the range of the last 5 like it", async () => {
  const { first } = await run({ a: { url: `${origin}/`, rate: 10, duration: "1s" } });
  const at = (minute: number, p95: number, more: Partial<RunRecord> = {}): RunRecord =>
    ({ ...first, batch: `${minute}`, startedAt: `2026-01-01T00:0${minute}:00.000Z`, latencyMs: { ...first.latencyMs!, p95 }, ...more });
  const runs = [at(0, 9_000), at(1, 343), at(2, 489, { errorRate: 0.1, result: "failed" }), at(3, 400), at(4, 350), at(5, 360), at(6, 5, { result: "stopped" }), at(7, 6, { load: "20/s for 1s" }), at(8, 785)];
  const report = markdown(lastBatches(runs, 1), runs);
  expect(report).toContain("| a | p95 is 785 ms (earlier runs: 343–489 ms) | 785 | 343–489 | 0.00% | 0.00%–10.00% |");
  expect(report).toContain("The response times include the network of the computer");
});

it("adds each run to the others of the test and compares it with the one before", async () => {
  const scenarios = { a: { url: `${origin}/`, rate: 10, duration: "1s" } };
  await run(scenarios, { title: "a|b", note: "before" });
  await run(scenarios, { title: "a|b", note: 'with "index", v2', labels: { version: "2" } });
  const runs = await readRuns(dir, "api");
  expect(runs.map(({ note }) => note)).toEqual(["before", 'with "index", v2']);
  const report = await readFile(join(dir, "results/api/report.md"), "utf8");
  expect(report).toMatch(/\| a\\\|b \| p95 is [\d.,]+ ms \(earlier run: [\d.,]+ ms\) \| [\d.,]+ \| [\d.,]+ \| 0\.00% \| 0\.00% \|/);
  expect(report).toMatch(/\| before \|.*\n.*version=2/);
  // A run is found by the ID of its command and by its labels.
  const [, last] = runs;
  expect(batchId("2026-12-29T01:30:00.123Z")).toBe("20261229-013000");
  expect(ofBatch(runs, batchId(last!.batch))).toEqual([last]);
  expect(withLabels(runs, { version: "2" })).toEqual([last]);
  expect(list(runs).split("\n").at(-1)).toMatch(new RegExp(`^\\| ${batchId(last!.batch)} \\| .* \\| a\\\\\\|b \\| .* \\| ok \\| with "index", v2 \\| version=2 \\|$`));
  // Only the last run is shown, still compared with the one before.
  expect(markdown(lastBatches(runs, 1), runs)).toContain("(earlier run: ");
  expect(markdown(lastBatches(runs, 1), runs)).not.toContain("| before |");
  const [head = "", first = "", second = "", ...rest] = csv(runs).split("\n");
  expect(rest).toEqual([]);
  expect(head).toMatch(/^started_at,ended_at,name,scenario,note,.*,p75_ms,.*,label_version$/);
  expect(first).toMatch(/,api,a\|b,before,10\/s for 1s,1,local,/);
  expect(second).toMatch(/,"with ""index"", v2",.*,2$/);
  await appendFile(join(dir, "results/api/runs.jsonl"), "{");
  await expect(readRuns(dir, "api")).rejects.toThrow("Line 3 of");
});

it("runs scenarios one after another with one report for all of them", async () => {
  respond = (request, response) => { response.statusCode = request.url === "/broken" ? 500 : 200; response.end(); };
  const { code, runs, errors } = await run({
    good: { url: `${origin}/`, rate: 10, duration: "500ms" },
    broken: { url: `${origin}/broken`, rate: 10, duration: "500ms" },
  });
  expect(code).toBe(1);
  expect(runs.map(({ errors }) => errors)).toEqual([{}, { status_5xx: 5 }]);
  expect(errors).toMatch(/Report: .*report\.md/);
  expect(await readFile(join(dir, "results/api/report.md"), "utf8")).toMatch(/\| good \| p95 is .*\n\| broken \| failed: Every request failed \|/);
});

it("gives secrets and flags to the scenario, and keeps it to its hosts", async () => {
  const seen: unknown[] = [];
  respond = (request, response) => { seen.push(request.headers.authorization); response.end(); };
  const { first } = await run({
    a: {
      rate: 1, duration: "1s",
      run: async (http, { KEY }) => {
        await http.get(origin, { headers: { Authorization: KEY } });
        await http.get("http://localhost:1/");
      },
    },
  }, { overrides: { rate: 4, duration: "500ms" } }, { KEY: "secret" });
  expect(seen).toEqual(["secret", "secret"]);
  expect(first.errors).toEqual({ host_not_allowed: 2 });
  expect(await readFile(join(dir, "results/api/runs.jsonl"), "utf8")).not.toContain("secret");
});

it("waits for slow responses, and stops when too many requests fail", async () => {
  respond = (_, response) => { setTimeout(() => response.end(), 700); };
  const slow = await run({ a: { url: origin, rate: 10, duration: "500ms" } });
  expect(slow.first).toMatchObject({ requests: 5, errors: {} });
  respond = (_, response) => { response.statusCode = 500; response.end(); };
  const failing = await run({ a: { url: origin, rate: 200, duration: "20s", abortOnErrorRate: 0.1 } });
  expect(failing.first).toMatchObject({ result: "aborted", reason: "error rate 1 > 0.1" });
});

it("keeps the exit code when the results could not be sent", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const scenarios = { a: { url: origin, rate: 10, duration: "300ms" }, b: { url: origin, rate: 10, duration: "300ms" } };
  const send = vi.fn(async () => ["Could not send the results to slack: HTTP 404"]);
  const code = await runAll(local({ config: { scenarios }, hosts: ["127.0.0.1"], secrets: {} }), { dir, name: "api", setup: undefined }, [{ scenario: "a" }, { scenario: "b" }], { send });
  expect(code).toBe(0);
  expect(send).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ scenario: "a" }), expect.objectContaining({ scenario: "b" })], expect.any(Array), []);
  expect(error).toHaveBeenLastCalledWith("Could not send the results to slack: HTTP 404");
});

it("names the scenarios without a result in what it sends", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const get = { url: origin, rate: 10, duration: "300ms" };
  const send = vi.fn(async () => []);
  const setup = vi.fn(() => ({})).mockImplementationOnce(() => ({})).mockImplementationOnce(() => { throw new Error("no login"); });
  const code = await runAll(local({ config: { scenarios: { a: get, b: get, c: get } }, hosts: ["127.0.0.1"], secrets: {} }), { dir, name: "api", setup }, [{ scenario: "a" }, { scenario: "b" }, { scenario: "c" }], { send });
  expect(code).toBe(2);
  expect(send).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ scenario: "a" })], expect.any(Array), ["b: error", "c: not run"]);
});

it("stops on Ctrl+C", async () => {
  setTimeout(() => process.emit("SIGINT", "SIGINT"), 300);
  const { code, first } = await run({ a: { url: origin, rate: 10, duration: "20s" }, b: { url: origin, rate: 10, duration: "20s" } });
  expect(code).toBe(1);
  expect(first.result).toBe("stopped");
  expect(first.elapsedMs).toBeLessThan(5_000);
});

it("measures each endpoint and checks the responses", async () => {
  respond = (request, response) => { response.end(JSON.stringify({ items: request.url === "/empty" ? [] : [1] })); };
  const seen: unknown[] = [];
  const { code, first } = await run({
    a: {
      rate: 4, duration: "500ms", pass: { errorRate: 0.1 },
      run: async (http) => {
        const check = async (response: Response) => (await response.json()).items.length > 0;
        const response = await http.get(`${origin}/items/${seen.length}?page=2`, { check });
        seen.push(await response.json());
        await http.post(`${origin}/empty`, "{}", { check, name: "Empty | list" });
      },
    },
  });
  expect(code).toBe(1);
  expect(seen).toEqual([{ items: [1] }, { items: [1] }]);
  expect(first).toMatchObject({ requests: 4, errors: { check_failed: 2 }, reason: expect.stringContaining("50% of the requests failed") });
  expect(first.endpoints).toMatchObject([
    { name: "GET /items/{id}", requests: 2, errors: {}, latencyMs: { p95: expect.any(Number) } },
    { name: "Empty | list", requests: 2, errors: { check_failed: 2 } },
  ]);
  const report = await readFile(join(dir, "results/api/report.md"), "utf8");
  expect(report).toMatch(/\| Endpoint \| Requests .*\n.*\n\| GET \/items\/\{id\} \| 2 \|.*\| 0 \|\n\| Empty \\\| list \| 2 \|.*\| 2 \|/);
  // Runs of earlier versions have no endpoints.
  expect(markdown([{ ...first, endpoints: undefined as never }], [])).not.toContain("Endpoint");
});

it("keeps keys out of the names of the endpoints", async () => {
  const { first } = await run({
    a: {
      rate: 1, duration: "1s",
      run: async (http, { KEY, VERSION }) => {
        await http.get(`${origin}/${VERSION}/bot${KEY}/send`);
        await http.get(`${origin}/x/${encodeURIComponent(KEY)}`, { name: `mine ${KEY}` });
        await http.get(`${origin}/y/${encodeURIComponent(KEY)}`);
      },
    },
  }, {}, { KEY: "12:se/cret$&", VERSION: "v2" });
  expect(first.endpoints.map(({ name }) => name)).toEqual(["GET /v2/bot{KEY}/send", "mine {KEY}", "GET /y/{KEY}"]);
  expect(await readFile(join(dir, "results/api/runs.jsonl"), "utf8")).not.toMatch(/se(\/|%2F)cret/);
});

it("keeps nested and partly encoded values out of the names of the endpoints", async () => {
  const { first } = await run({
    a: {
      rate: 1, duration: "1s",
      run: async (http, { KEY, login }) => {
        await http.get(`${origin}/x/${KEY}/y`);
        await http.get(`${origin}/z/${login.tokens[0]}`);
      },
    },
  }, {}, { KEY: "pa ss^wörd+=:", login: { tokens: ["nested-token"] } as never });
  expect(first.endpoints.map(({ name }) => name)).toEqual(["GET /x/{KEY}/y", "GET /z/{login}"]);
});

it("raises the load evenly", async () => {
  const { first } = await run({ a: { url: origin, rate: 10, rampTo: 90, duration: "2s" } }, { overrides: { duration: "1s" } });
  expect(first).toMatchObject({ load: "10/s to 90/s over 1s", iterations: 50, droppedIterations: 0 });
});

it("gives the result of each stage, and none for a single stage", async () => {
  respond = (request, response) => response.writeHead(request.url === "/" ? 200 : 500).end();
  let iteration = 0;
  const stages = [{ rate: 20, duration: "500ms" }, { rate: 40, duration: "500ms" }];
  // The first stage starts 10 iterations, which all succeed. Those of the second all fail.
  const { first } = await run({ a: { stages, run: async (http) => { await http.get(`${origin}/${iteration++ < 10 ? "" : "busy"}`); } } });
  expect(first.stages).toMatchObject([
    { load: "20/s for 500ms", requests: 10, errors: {} },
    { load: "40/s for 500ms", requests: 20, errors: { status_5xx: 20 } },
  ]);
  expect(first.stages?.[0]?.latencyMs?.p95).toBeGreaterThan(0);
  expect(first).toMatchObject({ requests: 30, errors: { status_5xx: 20 } });
  const { first: single } = await run({ a: { url: origin, rate: 10, duration: "500ms" } });
  expect(single.stages).toEqual([]);
});

it("counts an error of run as a failed iteration, not as a request", async () => {
  const { code, first, errors } = await run({
    a: { rate: 20, duration: "1s", run: async (http) => { await http.get(`${origin}/`); throw new Error("bug"); } },
    b: { rate: 20, duration: "1s", run: async () => { throw new Error("bug"); } },
  });
  expect(code).toBe(1);
  expect(first).toMatchObject({ requests: 20, errors: { script_error: 20 }, errorRate: 0.5 });
  expect(errors).toContain("No request completed: run threw an error in every iteration");
  expect(errors).toContain("Load: 20/s for 1s");
});

it("measures the response time up to the end of the body, which run can still read", async () => {
  respond = (_, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"items":');
    setTimeout(() => response.end("[1]}"), 150);
  };
  const seen: number[] = [];
  const { first } = await run({ a: { rate: 10, duration: "1s", run: async (http) => {
    const response = await http.get(`${origin}/`, { check: async (res) => (await res.json()).items.length === 1 });
    seen.push((await response.json()).items[0]);
  } } });
  expect(first).toMatchObject({ requests: 10, errors: {} });
  expect(first.latencyMs!.p50).toBeGreaterThanOrEqual(145);
  expect(seen).toEqual(Array(10).fill(1));
});

it("waits between two scenarios", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  const scenario = { url: `${origin}/`, rate: 10, duration: "1s" };
  const send = local({ config: { scenarios: { a: scenario, b: scenario } }, hosts: ["127.0.0.1"], secrets: {} });
  const started = Date.now();
  const code = await runAll(send, { dir, name: "api", setup: undefined }, [{ scenario: "a" }, { scenario: "b" }], { pauseMs: 1_500 });
  expect(code).toBe(0);
  expect(Date.now() - started).toBeGreaterThanOrEqual(3_500);
  expect(error.mock.calls.flat().join("\n")).toContain("Waiting 1.5s before the next scenario");
});

it("keeps a number of iterations going at a time with concurrency", async () => {
  let open = 0;
  let most = 0;
  respond = (_, response) => {
    most = Math.max(most, ++open);
    setTimeout(() => { open--; response.end("ok"); }, 20);
  };
  const { code, first } = await run({ a: { url: `${origin}/`, concurrency: 5, duration: "1s" } });
  expect(code).toBe(0);
  expect(most).toBe(5);
  expect(first).toMatchObject({ result: "ok", load: "5 at a time for 1s", errors: {}, droppedIterations: 0 });
  expect(first.requests).toBeGreaterThan(100);
  expect(first.requests).toBeLessThanOrEqual(250);
  expect(first.iterations).toBe(first.requests);
});
