import { describe, expect, it, vi } from "vitest";
import { SCENARIO_MODULE, type RunStatus } from "../../src/protocol";
import { parseCommand } from "../../src/cli/args";
import { bundleOptions, captureDeployUrl, deploy, wranglerConfig } from "../../src/cli/deploy";
import * as project from "../../src/cli/project";
import { formatSummary, run } from "../../src/cli/run";

const totals = {
  requests: 40, iterations: 48, droppedIterations: 8, achievedRps: 20,
  latencyMs: { min: 1, mean: 3, p50: 2, p90: 4, p95: 5, p99: 7, max: 9 },
  errors: { timeout: 2, status_5xx: 1 },
};
const sample: RunStatus = {
  id: "sample", state: "aborted", reason: "error rate threshold exceeded",
  options: { rate: 24, duration: "2m" }, startedAt: 100, elapsedMs: 2000,
  total: totals, regions: [{ region: "weur", runners: 1, ...totals }],
};

describe("run flags", () => {
  it("parses duration, rate, repeated regions, and JSON alongside a scenario path", () => {
    expect(parseCommand(["run", "cases/http.js", "--duration", "2m", "--rate", "10", "--region", "weur", "--region", "apac", "--json"]))
      .toEqual({ command: "run", path: "cases/http.js", overrides: { duration: "2m", rate: 10, regions: ["weur", "apac"] }, json: true });
  });

  it.each([["--duration", "0s"], ["--duration", "100"], ["--rate=Infinity"], ["--region", "unknown"], ["--rate=0"]])(
    "rejects invalid flags (%s %s)",
    (...flags) => expect(() => parseCommand(["run", ...flags])).toThrow(),
  );
});

describe("deployment", () => {
  it("sets the migration, bindings, compatibility date, and allowed hosts", () => {
    expect(wranglerConfig("load-test", ["api.example.com", "static.example.com"], new Date("2026-12-13T15:00:00Z"))).toEqual({
      name: "load-test", main: "worker.js", compatibility_date: "2026-12-13",
      durable_objects: { bindings: [{ name: "COORDINATOR", class_name: "Coordinator" }, { name: "RUNNER", class_name: "Runner" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Coordinator", "Runner"] }],
      vars: { ALLOWED_HOSTS: "api.example.com,static.example.com" },
      observability: { enabled: true },
    });
  });

  it("bundles the package Worker entry with a scenario alias", () => {
    expect(bundleOptions("/pkg/src/worker/index.ts", "/project/scenario.js", "/project/.edgeload/worker.js")).toEqual({
      entryPoints: ["/pkg/src/worker/index.ts"], outfile: "/project/.edgeload/worker.js",
      bundle: true, format: "esm", target: "es2022", conditions: ["workerd", "worker", "browser"],
      alias: { [SCENARIO_MODULE]: "/project/scenario.js" }, external: ["cloudflare:workers"],
    });
  });

  it("extracts the main worker URL from human and structured Wrangler output", () => {
    const url = "https://load-test.example-account.workers.dev";
    expect(captureDeployUrl(`Deployed load-test triggers (0.25 sec)\n  ${url}\nCurrent Version ID: 123\n`, "load-test")).toBe(url);
    expect(captureDeployUrl(`{"type":"deploy","targets":["${url}"]}\n`, "load-test")).toBe(url);
    expect(captureDeployUrl(`${url}.example.com\nhttps://preview-load-test.example-account.workers.dev`, "load-test")).toBeUndefined();
  });

  it("reports every guard rejection before bundling or spawning Wrangler", async () => {
    const config = JSON.stringify({ name: "load-test", hosts: ["localhost", "127.0.0.1"], verifyToken: "fixture" });
    await expect(deploy(".", config, "/missing/scenario.js"))
      .rejects.toThrow("localhost: localhost is not allowed; specify a domain name you own\n127.0.0.1: IP literals are not allowed; specify a domain name you own");
  });
});

describe("run results", () => {
  it("formats regional and total statistics, including the reason for aborting", () => {
    const stats = "40 requests  20.0 rps  min=1.0 ms  mean=3.0 ms  p50=2.0 ms  p90=4.0 ms  p95=5.0 ms  p99=7.0 ms  max=9.0 ms  errors: status_5xx=1, timeout=2  dropped iterations: 8";
    expect(formatSummary(sample)).toBe(`weur  ${stats}\ntotal  ${stats}\nRun aborted: error rate threshold exceeded`);
  });

  it("sends DELETE on SIGINT and returns the final stopped status as JSON", async () => {
    const credentials = vi.spyOn(project, "readCredentials").mockResolvedValue({ url: "http://localhost", token: "fixture" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const stopped = { ...sample, state: "stopped", reason: "stopped by request" };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => {
        process.emit("SIGINT", "SIGINT");
        return Response.json({ ...sample, state: "running" });
      })
      .mockResolvedValueOnce(Response.json(stopped));
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(run(".", { overrides: { rate: 24 } }, true)).resolves.toBe(1);
      expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
        ["http://localhost/runs", "POST"], ["http://localhost/runs/sample", "DELETE"],
      ]);
      expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify(stopped));
    } finally {
      vi.unstubAllGlobals();
      credentials.mockRestore();
      log.mockRestore();
    }
  });
});
