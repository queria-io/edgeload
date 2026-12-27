import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Scenario } from "../../src/config";
import type { RunStatus } from "../../src/protocol";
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
  const code = await runAll(send, { dir, setup: undefined }, Object.keys(scenarios).map((scenario) => ({ scenario, ...options })), true);
  const statuses: RunStatus[] = log.mock.calls.map(([line]) => JSON.parse(line));
  return { code, statuses, status: statuses[0]!, errors: error.mock.calls.flat().join("\n") };
}

it("sends the requests that are due and reuses the connections", async () => {
  const { code, status } = await run({ a: { url: `${origin}/`, rate: 50, duration: "1s" } });
  expect(code).toBe(0);
  expect(status).toMatchObject({ state: "done", elapsedMs: 1_000, total: { requests: 50, iterations: 50, droppedIterations: 0, errors: {} }, regions: [{ region: "local" }] });
  expect(connections).toBeLessThan(25);
});

it("saves the data with a report for people and one for AI, and compares it with the run before", async () => {
  const scenarios = { a: { url: `${origin}/`, rate: 10, duration: "1s" } };
  await run(scenarios, { title: "<b>search</b>", note: "before" });
  await run(scenarios, { title: "<b>search</b>", note: "after" });
  const files = (await readdir(join(dir, "results"))).sort();
  expect(files).toHaveLength(6);
  const read = (extension: string) => files.filter((file) => file.endsWith(extension)).map((file) => readFile(join(dir, "results", file), "utf8"));
  const [page = "", text = "", data = ""] = await Promise.all([read(".html")[1], read(".md")[1], read(".json")[1]]);
  expect(page).toContain("&#60;b&#62;search&#60;/b&#62;");
  expect(page).not.toContain("<b>search");
  expect(page).toMatch(/than the previous run|the same as the previous run/);
  expect(page).toContain(`href="${files[0]}"`);
  expect(text).toMatch(/\| p95 \(ms\) \| [\d.,]+ \| [\d.,]+ \|/);
  expect(text).toContain("from one computer");
  expect(JSON.parse(data)).toMatchObject({ note: "after", status: { total: { requests: 10 } } });
});

it("runs scenarios one after another with one report for all of them", async () => {
  respond = (request, response) => { response.statusCode = request.url === "/broken" ? 500 : 200; response.end(); };
  const { code, statuses, errors } = await run({
    good: { url: `${origin}/`, rate: 10, duration: "500ms" },
    broken: { url: `${origin}/broken`, rate: 10, duration: "500ms" },
  });
  expect(code).toBe(1);
  expect(statuses.map(({ total }) => total.errors)).toEqual([{}, { status_5xx: 5 }]);
  expect(errors).toMatch(/Report: .*-all-scenarios\.html/);
  const files = await readdir(join(dir, "results"));
  const summary = await readFile(join(dir, "results", files.find((file) => file.endsWith("all-scenarios.md"))!), "utf8");
  expect(summary).toMatch(/1 of 2 scenarios[^]*\| good \| ok \|.*\n\| broken \| failed \|/);
});

it("gives secrets and flags to the scenario, and keeps it to its hosts", async () => {
  const seen: unknown[] = [];
  respond = (request, response) => { seen.push(request.headers.authorization); response.end(); };
  const { status } = await run({
    a: {
      rate: 1, duration: "1s",
      run: async (http, { KEY }) => {
        await http.get(origin, { headers: { Authorization: KEY } });
        await http.get("http://localhost:1/");
      },
    },
  }, { overrides: { rate: 4, duration: "500ms" } }, { KEY: "secret" });
  expect(seen).toEqual(["secret", "secret"]);
  expect(status.total.errors).toEqual({ host_not_allowed: 2 });
  expect(await readFile(join(dir, "results", (await readdir(join(dir, "results"))).find((file) => file.endsWith(".json"))!), "utf8")).not.toContain("secret");
});

it("waits for slow responses, and stops when too many requests fail", async () => {
  respond = (_, response) => { setTimeout(() => response.end(), 700); };
  const slow = await run({ a: { url: origin, rate: 10, duration: "500ms" } });
  expect(slow.status.total).toMatchObject({ requests: 5, errors: {} });
  respond = (_, response) => { response.statusCode = 500; response.end(); };
  const failing = await run({ a: { url: origin, rate: 200, duration: "20s", abortOnErrorRate: 0.1 } });
  expect(failing.status).toMatchObject({ state: "aborted", reason: "error rate 1 > 0.1" });
});

it("stops on Ctrl+C", async () => {
  setTimeout(() => process.emit("SIGINT", "SIGINT"), 300);
  const { code, status } = await run({ a: { url: origin, rate: 10, duration: "20s" }, b: { url: origin, rate: 10, duration: "20s" } });
  expect(code).toBe(1);
  expect(status.state).toBe("stopped");
  expect(status.elapsedMs).toBeLessThan(5_000);
});
