import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SCENARIO_MODULE, type RunStatus } from "../../src/protocol";
import { afterInit, parseCommand, runCommand } from "../../src/cli/args";
import { bundleOptions, captureDeployUrl, deploy, fingerprint, isDeployed, parseAuthToken, waitUntilReady, wranglerConfig } from "../../src/cli/deploy";
import * as project from "../../src/cli/project";
import { droppedAdvice, failure, formatSummary, run } from "../../src/cli/run";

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
    expect(parseCommand(["run", "cases/http.js", "--duration", "2m", "--rate", "10", "--rate-per-runner", "2.5", "--region", "weur", "--region", "apac", "--json"]))
      .toEqual({ command: "run", path: "cases/http.js", overrides: { duration: "2m", rate: 10, ratePerRunner: 2.5, regions: ["weur", "apac"] }, json: true });
  });

  it.each([["--duration", "0s"], ["--duration", "100"], ["--rate=Infinity"], ["--region", "unknown"], ["--rate=0"], ["--rate-per-runner=0"]])(
    "rejects invalid flags (%s %s)",
    (...flags) => expect(() => parseCommand(["run", ...flags])).toThrow(),
  );
});

describe("next commands", () => {
  it("repeats the path given to init and deploy", () => {
    expect(afterInit("demo")).toMatch(/^  1\. cd demo\n/);
    expect(afterInit()).toMatch(/^  1\. Set your hostnames/);
    expect(runCommand("cases/http.js")).toBe("npx edgeload run cases/http.js");
    expect(runCommand()).toBe("npx edgeload run");
  });
});

describe("deployment", () => {
  it("sets the migration, bindings, compatibility date, and allowed hosts", () => {
    expect(wranglerConfig({ name: "load-test", hosts: [], secrets: ["API_KEY"] }, ["api.example.com", "static.example.com"], "abc")).toEqual({
      name: "load-test", main: "worker.js", compatibility_date: "2026-12-01",
      durable_objects: { bindings: [{ name: "COORDINATOR", class_name: "Coordinator" }, { name: "RUNNER", class_name: "Runner" }] },
      migrations: [{ tag: "v1", new_sqlite_classes: ["Coordinator", "Runner"] }],
      vars: { ALLOWED_HOSTS: "api.example.com,static.example.com", SCENARIO_SECRETS: "API_KEY", DEPLOYED: "abc" },
      observability: { enabled: true },
    });
  });

  it("deploys to the account in the config", () => {
    const accountId = "0123456789abcdef0123456789abcdef";
    expect(wranglerConfig({ name: "load-test", hosts: [], secrets: [], accountId }, [], "abc")).toMatchObject({ account_id: accountId });
  });

  it("rejects bad account IDs, reserved secret names and unset secrets", () => {
    const base = { name: "load-test", hosts: ["api.example.com"] };
    const parse = (extra: object) => project.parseConfig(JSON.stringify({ ...base, ...extra }));
    expect(() => parse({ accountId: "my-account" })).toThrow("accountId");
    for (const secrets of ["API_KEY", ["EDGELOAD_TOKEN"], ["RUNNER"], ["A-B"], [1]]) expect(() => parse({ secrets })).toThrow("secrets");
    expect(project.readSecrets(parse({ secrets: ["API_KEY"] }), { API_KEY: "k", OTHER: "x" })).toEqual({ API_KEY: "k" });
    expect(() => project.readSecrets(parse({ secrets: ["API_KEY"] }), {})).toThrow("Set API_KEY in your environment");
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
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    const config = JSON.stringify({ name: "load-test", hosts: ["localhost", "127.0.0.1"] });
    try {
      await expect(deploy(dir, config, "/missing/scenario.js"))
        .rejects.toThrow("localhost: localhost is not allowed; specify a domain name you own\n127.0.0.1: IP literals are not allowed; specify a domain name you own");
      expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(".edgeload/\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses a fresh local token when deploying a clone with a legacy token in its config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    const host = "api.example.com";
    const config = JSON.stringify({ name: "load-test", hosts: [host], verifyToken: "legacy-token" });
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    try {
      await writeFile(join(dir, ".gitignore"), "dist/");
      await expect(deploy(dir, config, "/missing/scenario.js")).rejects.toThrow("ownership not verified");
      const token = (await readFile(join(dir, ".edgeload", "verify-token"), "utf8")).trim();
      expect(token).toMatch(/^[0-9a-f]{32}$/);
      const url = `https://${host}/.well-known/edgeload-${token}.txt`;
      expect(fetch).toHaveBeenCalledWith(url, expect.any(Object));
      await expect(deploy(dir, config, "/missing/scenario.js"))
        .rejects.toThrow(`serve "${token}" at ${url}, or add TXT record _edgeload.${host} = "edgeload-verify=${token}"`);
      expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe("dist/\n.edgeload/\n");
    } finally {
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("initializes a local verification token separately from the shareable config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      await project.init(dir);
      expect(JSON.parse(await readFile(join(dir, "edgeload.json"), "utf8")))
        .toEqual({ name: "edgeload", hosts: ["api.example.com"] });
      expect(await readFile(join(dir, ".edgeload", "verify-token"), "utf8")).toMatch(/^[0-9a-f]{32}\n$/);
      expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(".edgeload/\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("init with a URL", () => {
  it("tells a URL from a directory", () => {
    const url = "https://api.example.com/v1/x?q=1";
    expect(parseCommand(["init"])).toEqual({ command: "init" });
    expect(parseCommand(["init", url])).toEqual({ command: "init", url });
    expect(parseCommand(["init", "demo", url])).toEqual({ command: "init", path: "demo", url });
    expect(() => parseCommand(["init", "a", "b"])).toThrow("Usage");
    expect(() => parseCommand(["init", "--rate", "1"])).toThrow("Run flags");
    expect(afterInit(undefined, url)).not.toContain("edgeload.json");
  });

  it("writes the hostname and the request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      await project.init(dir, "https://www.example.org/a?b=\"c\"");
      expect(JSON.parse(await readFile(join(dir, "edgeload.json"), "utf8")).hosts).toEqual(["www.example.org"]);
      expect(await readFile(join(dir, "scenario.js"), "utf8")).toContain('http.get("https://www.example.org/a?b=%22c%22")');
      await expect(project.init(join(dir, "local"), "http://localhost:8787/")).rejects.toThrow("localhost is not allowed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deployed scenario", () => {
  const config = JSON.stringify({ name: "load-test", hosts: ["api.example.com"] });
  const source = 'export const options = { rate: 1, duration: "1s" };\nexport default async (http) => { await http.get("https://api.example.com/"); };\n';

  it("needs a deploy until the current scenario, config and secrets are deployed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    const scenario = join(dir, "scenario.js");
    const withSecret = JSON.stringify({ ...JSON.parse(config), secrets: ["EDGELOAD_TEST_KEY"] });
    vi.stubEnv("EDGELOAD_TEST_KEY", "first");
    try {
      await writeFile(scenario, source);
      expect(await isDeployed(dir, withSecret, scenario)).toBe(false);
      await mkdir(join(dir, ".edgeload"));
      await writeFile(join(dir, ".edgeload", "credentials.json"), JSON.stringify({ deployed: await fingerprint(withSecret, scenario) }));
      expect(await isDeployed(dir, withSecret, scenario)).toBe(true);
      expect(await isDeployed(dir, withSecret.replace("api.", "www."), scenario)).toBe(false);
      vi.stubEnv("EDGELOAD_TEST_KEY", "second");
      expect(await isDeployed(dir, withSecret, scenario)).toBe(false);
      vi.stubEnv("EDGELOAD_TEST_KEY", "first");
      await writeFile(scenario, source.replace("rate: 1", "rate: 2"));
      expect(await isDeployed(dir, withSecret, scenario)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads the token wrangler prints and ignores other credentials", () => {
    expect(parseAuthToken('notice\n{"type":"oauth","token":"abc"}\n')).toBe("abc");
    expect(parseAuthToken('{"type":"api_key","key":"k","email":"e"}')).toBeUndefined();
    expect(parseAuthToken("not logged in")).toBeUndefined();
  });

  it("waits until this deploy answers, not the previous one", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("Unauthorized", { status: 401 }))
      .mockResolvedValueOnce(new Response("previous"))
      .mockResolvedValueOnce(new Response("current"));
    vi.stubGlobal("fetch", fetch);
    try {
      await waitUntilReady("https://load-test.example.workers.dev", "t", "current", { attempts: 4, intervalMs: 0 });
      expect(fetch).toHaveBeenCalledTimes(4);
      fetch.mockImplementation(async () => new Response("current", { status: 404 }));
      await expect(waitUntilReady("https://load-test.example.workers.dev", "t", "current", { attempts: 2, intervalMs: 0 }))
        .rejects.toThrow("did not become ready");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("run results", () => {
  it("formats regional and total statistics, including the reason for aborting", () => {
    const stats = "40 requests  20.0 rps  min=1.0 ms  mean=3.0 ms  p50=2.0 ms  p90=4.0 ms  p95=5.0 ms  p99=7.0 ms  max=9.0 ms  errors: status_5xx=1, timeout=2  dropped iterations: 8";
    expect(formatSummary(sample)).toBe(`weur  ${stats}\ntotal  ${stats}\n8 iterations were skipped because the runners were busy. Try a lower --rate or more regions.\nRun aborted: error rate threshold exceeded`);
  });

  it("fails a finished run in which no request succeeded", () => {
    const done = { ...sample, state: "done" as const };
    expect(failure(done)).toBeUndefined();
    expect(failure({ ...done, total: { ...totals, errors: { status_5xx: 30, timeout: 10 } } })).toBe("Every request failed");
    expect(failure({ ...done, total: { ...totals, requests: 0, errors: {} } })).toBe("No request completed");
  });

  it("suggests a rate per runner that suits the response time", () => {
    const slow = { ...totals, requests: 48, latencyMs: { ...totals.latencyMs, p95: 1000 } };
    const status = { ...sample, options: { rate: 24, duration: "2m" }, total: slow };
    expect(droppedAdvice(status)).toContain("--rate-per-runner 4.8 (now 24)");
    expect(droppedAdvice({ ...status, total: { ...slow, requests: 96 } })).toContain("--rate-per-runner 2.4");
    expect(droppedAdvice({ ...status, total: { ...slow, latencyMs: null } })).toContain("lower --rate");
    expect(droppedAdvice({ ...status, total: { ...slow, droppedIterations: 0 } })).toBeUndefined();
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

  it("keeps polling through a failed poll and shows why the Worker rejected a run", async () => {
    const credentials = vi.spyOn(project, "readCredentials").mockResolvedValue({ url: "http://localhost", token: "fixture" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ ...sample, state: "running" }))
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(Response.json({ ...sample, state: "done" }))
      .mockResolvedValueOnce(Response.json({ error: "Invalid regions" }, { status: 400 }));
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(run(".", {}, true)).resolves.toBe(0);
      await expect(run(".", {}, true)).rejects.toThrow("POST /runs returned HTTP 400: Invalid regions");
    } finally {
      vi.unstubAllGlobals();
      credentials.mockRestore();
      log.mockRestore();
    }
  }, 10_000);
});
