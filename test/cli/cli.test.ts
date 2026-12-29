import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Pass, RunStatus, StartRunRequest } from "../../src/protocol";
import { record } from "../../src/worker/histogram";
import { stats, toWire } from "../../src/worker/stats";
import { failure } from "../../src/outcome";
import { afterInit, parseCommand } from "../../src/cli/args";
import { cloudflare, findAccount, migration, parseAuthToken, upload } from "../../src/cli/cloudflare";
import { deploy, fingerprint, isDeployed, waitUntilReady, workerMetadata } from "../../src/cli/deploy";
import * as project from "../../src/cli/project";
import { cloud } from "../../src/cli/cloud";
import { droppedAdvice, formatSummary, Rejected, runAll, type Output, type Sender } from "../../src/cli/run";
import { painter, screen } from "../../src/cli/screen";

const totals = {
  requests: 40, iterations: 48, droppedIterations: 8, restarts: 0, achievedRps: 20,
  latencyMs: { min: 1, mean: 3, p50: 2, p75: 3, p90: 4, p95: 5, p99: 7, max: 9 },
  errors: { timeout: 2, status_5xx: 1 },
  responses: { under800ms: 38, from800To1200ms: 0, from1200ms: 0 },
};
const get = { url: "https://api.example.com/", rate: 1, duration: "1s" };
const projectWith = (dir: string, hosts: string[]): project.Project =>
  ({ dir, name: "load-test", file: "/missing/edgeload.config.ts", code: "", setup: undefined, config: { scenarios: { a: get } }, scenarios: ["a"], settings: { name: "load-test", hosts, secrets: [] } });
const sample: RunStatus = {
  id: "sample", state: "aborted", reason: "error rate threshold exceeded",
  options: { rate: 24, duration: "2m" }, startedAt: 100, elapsedMs: 2000,
  total: totals, distribution: [{ upToMs: 3, count: 36 }, { upToMs: 9, count: 4 }], regions: [{ region: "weur", runners: 1, ...totals }], endpoints: [], stages: [],
};

const plain = { labels: {}, send: [], failFast: false, yes: false };

describe("edgeload <url>", () => {
  it("takes the same flags as run", () => {
    const url = "https://api.example.com/x";
    expect(parseCommand([url])).toEqual({ command: "url", url, headers: {}, overrides: {}, ...plain });
    expect(parseCommand([url, "--on", "cloudflare", "--region", "weur", "--json"])).toEqual({ command: "url", url, headers: {}, overrides: { regions: ["weur"] }, ...plain, on: "cloudflare", format: "json" });
    expect(parseCommand([url, "-q", "20", "-z", "30s"])).toMatchObject({ overrides: { rate: 20, duration: "30s" } });
    expect(parseCommand([url, "--ramp-to", "50"])).toMatchObject({ overrides: { rampTo: 50 } });
    expect(parseCommand([url, "-H", "Authorization: Bearer a:b", "-H", "X-A:1"])).toMatchObject({ headers: { Authorization: "Bearer a:b", "X-A": "1" } });
    expect(() => parseCommand([url, "-H", "secret"])).toThrow(/^Expected -H "Name: value"$/);
    expect(() => parseCommand(["run", "-H", "A: b"])).toThrow("only available with a URL");
    expect(() => parseCommand([url, "extra"])).toThrow("Usage");
    expect(() => parseCommand(["ftp://api.example.com/"])).toThrow("Usage");
  });

  it("reuses one project for every URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      await project.urlProject("https://a.example.com/", dir);
      const { name, settings, scenarios, file } = await project.urlProject("https://b.example.com/x", dir);
      expect(name).toBe("b.example.com");
      expect(settings).toMatchObject({ name: "edgeload-url", hosts: ["b.example.com"] });
      // The documentation deletes the Worker with the config itself.
      expect((await project.openProject(file)).settings.name).toBe("edgeload-url");
      expect(scenarios).toEqual(["url"]);
      expect(await readFile(file, "utf8")).toContain('"https://b.example.com/x"');
      expect((await project.urlProject("http://localhost:3000/", dir)).settings.hosts).toEqual(["localhost"]);
      expect((await project.urlProject("http://[::1]:3000/", dir)).settings.hosts).toEqual(["[::1]"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps runs that start at the same time apart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      const hosts = Array.from({ length: 20 }, (_, i) => `h${i}.example.com`);
      const projects = await Promise.all(hosts.map((host) => project.urlProject(`https://${host}/`, dir)));
      expect(projects.map(({ settings }) => settings.hosts)).toEqual(hosts.map((host) => [host]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("run flags", () => {
  it("parses duration, rate, repeated regions, and JSON alongside a scenario name", () => {
    expect(parseCommand(["run", "search", "--duration", "2m", "--rate", "10", "--rate-per-runner", "2.5", "--region", "weur", "--region", "apac", "--note", "after the fix", "--label", "version=1.2=b", "--fail-fast", "--csv", "--on", "cloudflare", "-y"]))
      .toEqual({ command: "run", names: ["search"], overrides: { duration: "2m", rate: 10, ratePerRunner: 2.5, regions: ["weur", "apac"] }, note: "after the fix", labels: { version: "1.2=b" }, send: [], failFast: true, format: "csv", on: "cloudflare", yes: true });
  });

  it.each([["--region", "weur"], ["--rate-per-runner", "5"], ["--yes"]])("needs --on for %s", (...flags) => {
    expect(() => parseCommand(["run", ...flags])).toThrow("only available with --on");
  });

  it("reads the arguments of report", () => {
    expect(parseCommand(["report"])).toEqual({ command: "report", last: 1, send: [] });
    expect(parseCommand(["report", "--all", "--json"])).toEqual({ command: "report", all: true, format: "json", send: [] });
    expect(() => parseCommand(["report", "--all", "--last", "2"])).toThrow("--all prints every run");
    expect(parseCommand(["report", "https://api.example.com/x", "--last", "2", "--csv"])).toEqual({ command: "report", format: "csv", url: "https://api.example.com/x", last: 2, send: [] });
    expect(parseCommand(["report", "--send", "slack"])).toEqual({ command: "report", last: 1, send: ["slack"] });
    expect(parseCommand(["run", "--send", "slack", "--send", "github:12"])).toMatchObject({ send: ["slack", "github:12"] });
    expect(parseCommand(["run", "--send", "list"])).toMatchObject({ names: ["list"], send: [""] });
    expect(parseCommand(["report", "--send"])).toMatchObject({ send: [""], last: 1 });
    expect(() => parseCommand(["run", "--send", "slack:12"])).toThrow("Unknown --send slack:12");
    expect(() => parseCommand(["run", "--send=Mail"])).toThrow("Unknown --send Mail");
    // A name in lowercase may be a function in send of the config.
    expect(parseCommand(["run", "--send=sheets"])).toMatchObject({ send: ["sheets"] });
    expect(parseCommand(["report", "20261229-013000", "--label", "version=2"])).toEqual({ command: "report", id: "20261229-013000", labels: { version: "2" }, send: [] });
    expect(parseCommand(["report", "--label", "version=2"])).toMatchObject({ last: 1 });
    expect(parseCommand(["report", "20261229-013000", "https://api.example.com/x", "--send", "slack"])).toMatchObject({ id: "20261229-013000", url: "https://api.example.com/x", last: undefined });
    expect(parseCommand(["report", "--list"])).toEqual({ command: "report", list: true, send: [] });
    expect(() => parseCommand(["report", "yesterday"])).toThrow("is not the ID of a run");
    expect(() => parseCommand(["report", "--list", "--csv"])).toThrow("--list shows the IDs only");
    expect(() => parseCommand(["report", "--rate", "1"])).toThrow("--rate is not available");
    expect(() => parseCommand(["report", "--last", "0"])).toThrow("positive integer");
    expect(() => parseCommand(["run", "--last", "1"])).toThrow("only available with edgeload report");
    expect(() => parseCommand(["run", "--md", "--csv"])).toThrow("only one of");
    expect(() => parseCommand(["run", "--label", "v1"])).toThrow("key=value");
  });

  it("names the results after the test and never takes the Worker name of something else", () => {
    const read = (name?: string) => project.readConfig({ name, scenarios: { a: get } });
    expect(read()).toMatchObject({ name: "api.example.com", settings: { name: "edgeload-api-example-com" } });
    expect(read("search.v2")).toMatchObject({ name: "search.v2", settings: { name: "edgeload-search-v2" } });
    expect(read("edgeload-url").settings.name).toBe("edgeload-url");
    expect(() => read("../x")).toThrow("Expected name");
  });

  it("asks nothing else of deploy than whether to go on", () => {
    expect(parseCommand(["deploy", "--on", "lambda", "--yes"])).toEqual({ command: "deploy", on: "lambda", config: undefined, yes: true });
    expect(() => parseCommand(["deploy", "--rate", "1"])).toThrow("Run flags");
    expect(() => parseCommand(["delete", "--yes"])).toThrow("Run flags");
  });

  it("knows the regions of each place", () => {
    const run = (...flags: string[]) => parseCommand(["run", ...flags]);
    expect(run("--on", "lambda", "--region", "ap-northeast-1", "--region", "weur")).toMatchObject({ on: "lambda", overrides: { regions: ["ap-northeast-1", "weur"] } });
    expect(() => run("--on", "cloudflare", "--region", "ap-northeast-1")).toThrow("is a region of AWS");
    expect(() => run("--on", "azure")).toThrow("Expected cloudflare or lambda");
    expect(() => run("--cloud")).toThrow("--cloud is now --on cloudflare");
    expect(() => parseCommand(["delete"])).toThrow("Add --on cloudflare or --on lambda");
  });

  it.each([["--duration", "0s"], ["--duration", "100"], ["--rate=Infinity"], ["--region", "unknown"], ["--rate=0"], ["--rate-per-runner=0"]])(
    "rejects invalid flags (%s %s)",
    (...flags) => expect(() => parseCommand(["run", "--on", "cloudflare", ...flags])).toThrow(),
  );
});

describe("next commands", () => {
  it("repeats the path given to init", () => {
    expect(afterInit("demo")).toMatch(/^  1\. cd demo\n/);
    expect(afterInit()).toMatch(/^  1\. Set your URL/);
  });
});

describe("deployment", () => {
  it("uploads the bindings and the secrets, and deletes the results that earlier versions kept", async () => {
    const calls: { method: string; path: string; body?: unknown }[] = [];
    const answers: Record<string, unknown> = {
      "/accounts/a1/workers/scripts": [{ id: "other", migration_tag: "v2" }, { id: "load-test", migration_tag: "v2" }],
      "/accounts/a1/workers/subdomain": { subdomain: "example-account" },
    };
    const api = async <T>(method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      return answers[path] as T;
    };
    const metadata = workerMetadata({ ALLOWED_HOSTS: "api.example.com" }, { API_KEY: "k" });
    const url = await upload(api, "a1", { name: "load-test", code: "export {}", metadata, classes: ["Runner"] });
    expect(url).toBe("https://load-test.example-account.workers.dev");
    expect(calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /accounts/a1/workers/scripts", "GET /accounts/a1/workers/subdomain",
      "PUT /accounts/a1/workers/scripts/load-test", "POST /accounts/a1/workers/scripts/load-test/subdomain",
    ]);
    const form = calls[2]?.body as FormData;
    expect(JSON.parse(String(form.get("metadata")))).toEqual({
      main_module: "worker.js", compatibility_date: "2026-12-01", observability: { enabled: true },
      bindings: [
        { type: "durable_object_namespace", name: "RUNNER", class_name: "Runner" },
        { type: "plain_text", name: "ALLOWED_HOSTS", text: "api.example.com" },
        { type: "secret_text", name: "API_KEY", text: "k" },
      ],
      migrations: { old_tag: "v2", new_tag: "v4", steps: [{ deleted_classes: ["History", "Coordinator"] }] },
    });
    expect((form.get("worker.js") as File).type).toBe("application/javascript+module");
    expect(calls[3]?.body).toEqual({ enabled: true, previews_enabled: false });
    expect(migration(["Runner"])).toEqual({ new_tag: "v4", steps: [{ new_sqlite_classes: ["Runner"] }] });
    expect(["v1", "v3"].map((tag) => migration(["Runner"], tag))).toEqual(["v1", "v3"].map((old_tag) => ({ old_tag, new_tag: "v4", steps: [{ deleted_classes: ["Coordinator"] }] })));
    expect(migration(["Runner"], "v4")).toBeUndefined();
  });

  it("deploys to the account that is set or is the only one", async () => {
    const withAccounts = (...ids: string[]) => async <T>() => ids.map((id) => ({ id, name: `name ${id}` })) as T;
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    try {
      expect(await findAccount(withAccounts("a", "b"), "config")).toBe("config");
      expect(await findAccount(withAccounts("a"))).toBe("a");
      await expect(findAccount(withAccounts("a", "b"))).rejects.toThrow("CLOUDFLARE_ACCOUNT_ID to the Cloudflare account to deploy to\n  a  name a\n  b  name b");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("says what Cloudflare answered, without the account ID", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 }));
    try {
      await expect(cloudflare("t")("GET", "/accounts/a1/workers/scripts")).rejects.toThrow(/^Cloudflare: Authentication error \(code 10000\)$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects bad account IDs, reserved secret names and unset secrets", () => {
    const read = (extra: object) => project.readConfig({ scenarios: { a: get }, ...extra }).settings;
    expect(() => read({ accountId: "my-account" })).toThrow("accountId");
    for (const secrets of ["API_KEY", ["EDGELOAD_TOKEN"], ["RUNNER"], ["A-B"], [1]]) expect(() => read({ secrets })).toThrow("secrets");
    expect(project.readSecrets(read({ secrets: ["API_KEY"] }), { API_KEY: "k", OTHER: "x" })).toEqual({ API_KEY: "k" });
    expect(() => project.readSecrets(read({ secrets: ["API_KEY"] }), {})).toThrow("Set API_KEY in your environment");
  });

  it("takes the hosts from the URLs and says which scenario is wrong", () => {
    const run = async () => {};
    const { rate, duration } = get;
    expect(project.readConfig({ hosts: ["www.example.com"], scenarios: { b: get, a: { run, rate, duration } } }))
      .toMatchObject({ name: "www.example.com", settings: { name: "edgeload-www-example-com", hosts: ["www.example.com", "api.example.com"], secrets: [] }, scenarios: ["b", "a"] });
    const read = (scenario: object) => () => project.readConfig({ scenarios: { a: scenario as typeof get } });
    expect(read({ run, rate, duration })).toThrow("Expected hosts");
    expect(read({ ...get, run })).toThrow("Scenario a: Expected either url or run");
    expect(read({ rate, duration })).toThrow("Scenario a: Expected either url or run");
    expect(read({ ...get, duration: "soon" })).toThrow("Scenario a: Expected a positive duration");
    expect(read({ ...get, stages: [get] })).toThrow("Expected either stages");
    expect(read({ ...get, rampTo: -1 })).toThrow("Invalid rampTo");
    expect(read({ ...get, check: "ok" })).toThrow("Expected check to be a function");
    expect(read({ run: () => undefined, check: () => true, rate: 1, duration: "1s" })).toThrow("Set the check of each request in run");
    expect(read({ url: get.url, stages: [] })).toThrow("Invalid stages");
    expect(read({ ...get, pass: { p59: "1s" } })).toThrow("Unknown pass.p59");
    expect(read({ ...get, pass: { p95: 500 } })).toThrow("Expected a positive duration");
    expect(() => project.readConfig(undefined as never)).toThrow("default export");
  });

  it("reads a TypeScript config, whatever the package.json next to it says", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      await writeFile(join(dir, "package.json"), '{ "type": "commonjs" }');
      await writeFile(join(dir, "steps.ts"), 'import type { Http } from "edgeload";\nexport const steps = async (http: Http) => { await http.get("https://api.example.com/"); };\n');
      await writeFile(join(dir, "edgeload.config.ts"), `import { defineConfig } from "edgeload";
import { steps } from "./steps";
export default defineConfig({ hosts: ["api.example.com"], scenarios: { a: { run: steps, rate: 1 as number, duration: "1s" } } });
`);
      await mkdir(join(dir, "below"));
      const file = await project.findConfig(join(dir, "below"));
      expect(await project.openProject(file)).toMatchObject({ dir, file: join(dir, "edgeload.config.ts"), scenarios: ["a"] });
      await rm(file);
      await writeFile(join(dir, "edgeload.json"), "{}");
      await expect(project.findConfig(dir)).rejects.toThrow("edgeload.json is no longer used");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports every guard rejection before it logs in or bundles", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      await expect(deploy(projectWith(dir, ["localhost", "127.0.0.1"]), true))
        .rejects.toThrow("localhost: localhost is not allowed; specify a public domain name\n127.0.0.1: IP literals are not allowed; specify a public domain name");
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("shows what it would create, and creates nothing without a yes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => Response.json({
      success: true,
      result: String(input).includes("?") ? [{ id: "a1", name: "My account" }] : { id: "a1", name: "My account" },
    }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "t");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
    try {
      const file = join(dir, "edgeload.config.js");
      await writeFile(file, `export default ${JSON.stringify({ scenarios: { a: { ...get, url: "https://api.one.test/" } } })};`);
      await expect(deploy(await project.openProject(file), false)).rejects.toThrow("Nothing was created. Add --yes");
      expect(error.mock.calls.flat().join("\n")).toMatch(/Account: +My account\n +Worker: +edgeload-api-one-test\n +Sends to: api\.one\.test/);
      expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
      expect(await project.readCredentials(dir)).toEqual({});
      expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(".edgeload/\n");
      // What this folder has deployed is not left behind under another name.
      await mkdir(join(dir, ".edgeload"), { recursive: true });
      await writeFile(join(dir, ".edgeload", "credentials.json"), JSON.stringify({ url: "https://edgeload-old.example.workers.dev", token: "t", accountId: "a1" }));
      await expect(deploy(await project.openProject(file), true)).rejects.toThrow("This folder has deployed edgeload-old, and the config now names edgeload-api-one-test");
      expect(fetch.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
    } finally {
      error.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates only the config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      await project.init(dir);
      expect(await project.openProject(join(dir, "edgeload.config.ts")))
        .toMatchObject({ name: "api.example.com", settings: { name: "edgeload-api-example-com", hosts: ["api.example.com"] }, scenarios: ["example"] });
      expect(await readdir(dir)).toEqual(["edgeload.config.ts"]);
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
    expect(afterInit(undefined, url)).not.toContain("Set your URL");
  });

  it("writes the URL once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    try {
      await project.init(dir, "https://www.example.org/a?b=\"c\"");
      expect(await readFile(join(dir, "edgeload.config.ts"), "utf8")).toContain('url: "https://www.example.org/a?b=%22c%22"');
      await expect(project.init(dir)).rejects.toThrow("already exists");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("deployed config", () => {
  it("needs a deploy until the current config and secrets are deployed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "edgeload-cli-"));
    const file = join(dir, "edgeload.config.js");
    const source = `export default ${JSON.stringify({ secrets: ["EDGELOAD_TEST_KEY"], scenarios: { a: get } })};`;
    const deployed = async () => isDeployed(await project.openProject(file));
    vi.stubEnv("EDGELOAD_TEST_KEY", "first");
    try {
      await writeFile(file, source);
      expect(await deployed()).toBe(false);
      await mkdir(join(dir, ".edgeload"));
      await writeFile(join(dir, ".edgeload", "credentials.json"), JSON.stringify({ deployed: fingerprint(await project.openProject(file)) }));
      expect(await deployed()).toBe(true);
      vi.stubEnv("EDGELOAD_TEST_KEY", "second");
      expect(await deployed()).toBe(false);
      vi.stubEnv("EDGELOAD_TEST_KEY", "first");
      await writeFile(file, source.replace('"rate":1', '"rate":2'));
      expect(await deployed()).toBe(false);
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
  let dir = "";
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "edgeload-cli-")); });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  /** A sender that answers the start and each poll with the next status, as a run somewhere else would. */
  function canned(...answers: (() => RunStatus | Promise<RunStatus>)[]) {
    const requests: StartRunRequest[] = [];
    const next = async () => {
      const answer = answers.shift();
      if (!answer) throw new Error("No answer left");
      return answer();
    };
    const send: Sender = async (request) => {
      requests.push(request);
      return { status: await next(), pollMs: 1, poll: next, series: async () => [] };
    };
    return { send, requests };
  }

  /** A Worker whose runners have measured 40 requests. `answer` replaces what it says to a request. */
  function stubWorker(answer: (ask: string, count: number) => Response | undefined | Promise<Response | undefined> = () => undefined) {
    const measured = stats();
    measured.requests = measured.iterations = 40;
    for (let i = 0; i < 40; i++) record(measured.latency, 2);
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const { ask, regions } = JSON.parse(String(init.body));
      asked.push(ask);
      expect([url.pathname.slice(0, 18), init.method]).toEqual(["/deploys/abc/runs/", "POST"]);
      const replaced = await answer(ask, asked.filter((one) => one === ask).length);
      if (replaced) return replaced;
      if (ask === "version") return Response.json({ ready: true });
      if (ask === "start") return Response.json({ startedAt: Date.now() + 86_400_000, now: Date.now() + 86_400_000 });
      return Response.json({ regions: regions.map((_: string, i: number) => toWire(i ? stats() : measured)), pending: false, unwatched: false });
    });
    return asked;
  }
  const scenarios = { a: { ...get, duration: "1500ms", regions: ["weur" as const] } };

  it("formats the distribution, the regions and the reason for aborting", () => {
    const twoRegions = { ...sample, regions: [...sample.regions, { ...totals, region: "apac" as const, runners: 1 }] };
    expect(formatSummary(twoRegions, "scenario.js")).toBe(`scenario.js

region  requests  req/s  mean  p50  p75  p90  p95  p99  max  errors
weur          40   20.0   3.0  2.0  3.0  4.0  5.0  7.0  9.0       3
apac          40   20.0   3.0  2.0  3.0  4.0  5.0  7.0  9.0       3
total         40   20.0   3.0  2.0  3.0  4.0  5.0  7.0  9.0       3
(response times in ms)

Errors: status_5xx 1, timeout 2

Response time
  3.0 ms  36  ${"■".repeat(40)}
  9.0 ms   4  ■■■■

8 iterations were skipped because the runners were busy or late. Try a lower --rate or more regions.
Run aborted: error rate threshold exceeded after 2.0s`);
  });

  it("formats a run without responses", () => {
    const empty = { ...totals, requests: 0, droppedIterations: 0, errors: {}, latencyMs: null };
    const status = { ...sample, total: empty, distribution: [], regions: [{ ...empty, region: "weur" as const, runners: 1 }] };
    expect(formatSummary(status, "scenario.js")).not.toContain("Response time");
    expect(screen(status, "scenario.js", 120_000, []).join("\n")).toContain("0 requests  20.0 req/s  0.00% errors");
  });

  it("draws the progress over the previous frame, within the terminal", () => {
    const lines = screen(sample, "https://api.example.com/", 4000, [10, 20, 40]);
    expect(lines.slice(0, 5)).toEqual([
      "https://api.example.com/", `${"█".repeat(15)}${"░".repeat(15)}  2s / 4s`, "",
      "40 requests  20.0 req/s  7.50% errors", "req/s  ▃▅█",
    ]);
    const write = vi.fn();
    const { draw, clear } = painter(Object.assign(new PassThrough(), { write, rows: 4, columns: 10 }) as unknown as NodeJS.WriteStream);
    draw(lines);
    clear();
    clear();
    expect(write.mock.calls).toEqual([[expect.stringMatching(/^https:\/\/a\n[^\n]*\n\n$/)], ["\x1b[3A\r\x1b[J"]]);
  });

  it("fails a finished run in which no request succeeded", () => {
    const done = { ...sample, state: "done" as const };
    expect(failure(done)).toBeUndefined();
    expect(failure({ ...done, total: { ...totals, errors: { status_5xx: 30, timeout: 10 } } })).toBe("Every request failed");
    expect(failure({ ...done, total: { ...totals, errors: { network: 30, timeout: 10 } } })).toMatch(/reached from the internet$/);
    const inAws = { ...done, regions: done.regions.map((region) => ({ ...region, region: "us-east-1" as const })) };
    expect(failure({ ...inAws, total: { ...totals, errors: { timeout: 40 } } })).toMatch(/reached from the internet, or from the VPC of the functions$/);
    expect(failure({ ...done, total: { ...totals, errors: { status_4xx: 40 } } })).toContain("blocks bots");
    expect(failure({ ...done, total: { ...totals, requests: 0, errors: {} } })).toBe("No request completed");
  });

  it("fails a finished run in which a region sent nothing", () => {
    const silent = { ...totals, requests: 0, iterations: 0, droppedIterations: 0, region: "apac" as const, runners: 1 };
    const done = { ...sample, state: "done" as const, regions: [...sample.regions, silent] };
    expect(failure(done)).toBe("No requests were sent from apac. Run the test again");
    expect(failure({ ...done, options: { rate: 1, duration: "3s" } })).toBeUndefined();
  });

  it("fails a finished run that misses its criteria", () => {
    const withPass = (pass: Pass) => failure({ ...sample, state: "done", options: { rate: 24, duration: "2m", pass } });
    expect(withPass({ p95: "5ms", errorRate: 0.075 })).toBeUndefined();
    expect(withPass({ p95: "4ms", max: "1s", errorRate: 0.05 })).toBe("p95 is 5 ms, more than 4ms; 7.5% of the requests failed, more than 5%");
  });

  it("suggests a rate per runner that suits the response time", () => {
    const slow = { ...totals, requests: 48, latencyMs: { ...totals.latencyMs, p95: 1000 } };
    const status = { ...sample, options: { rate: 24, duration: "2m" }, total: slow };
    expect(droppedAdvice(status)).toContain("--rate-per-runner 4.8 (now 24)");
    expect(droppedAdvice({ ...status, total: { ...slow, requests: 96 } })).toContain("--rate-per-runner 2.4");
    expect(droppedAdvice({ ...status, total: { ...slow, latencyMs: null } })).toContain("lower --rate");
    expect(droppedAdvice({ ...status, total: { ...slow, droppedIterations: 0 } })).toBeUndefined();
  });

  it("stops the runners on SIGINT and returns the final stopped status as JSON", async () => {
    const credentials = vi.spyOn(project, "readCredentials").mockResolvedValue({ url: "http://localhost", token: "fixture", deployed: "abc" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const asked = stubWorker((ask) => {
      if (ask === "read") process.emit("SIGINT", "SIGINT");
      return undefined;
    });
    try {
      await expect(runAll(cloud(dir, { scenarios }), { dir, name: "api", setup: undefined }, [{ scenario: "a", overrides: { rate: 24, duration: "2m" } }], { format: "json" })).resolves.toBe(1);
      expect(asked).toEqual(["version", "start", "read", "stop"]);
      expect(log).toHaveBeenCalledTimes(1);
      const saved = await readFile(join(dir, "results/api/runs.jsonl"), "utf8");
      expect(saved).toBe(`${log.mock.calls[0]?.[0]}\n`);
      // The clock of the Worker is a day ahead.
      const { startedAt } = JSON.parse(saved);
      expect(Math.abs(Date.parse(startedAt) - Date.now())).toBeLessThan(5_000);
      expect(JSON.parse(saved)).toMatchObject({
        name: "api", scenario: "a", note: "", labels: {}, result: "stopped", load: "24/s for 2m", errorRate: 0, requests: 40,
        latencyMs: { p50: 2 }, responses: { under800ms: 40 }, regions: [{ region: "weur", runners: 1, requests: 40 }],
      });
    } finally {
      vi.unstubAllGlobals();
      credentials.mockRestore();
      log.mockRestore();
    }
  });

  it("keeps polling through a failed poll and shows why the Worker rejected a run", async () => {
    const credentials = vi.spyOn(project, "readCredentials").mockResolvedValue({ url: "http://localhost", token: "fixture", deployed: "abc" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const run = () => runAll(cloud(dir, { scenarios }), { dir, name: "api", setup: undefined }, [{ scenario: "a" }], { format: "json" });
    try {
      const asked = stubWorker((ask, count) => {
        if (ask === "read" && count === 1) throw new TypeError("fetch failed");
        return ask === "close" && count === 1 ? Response.json({ error: "Could not reach 1 of 1 runners" }, { status: 502 }) : undefined;
      });
      await expect(run()).resolves.toBe(0);
      expect(asked.slice(0, 3)).toEqual(["version", "start", "read"]);
      expect(asked.slice(-3)).toEqual(["close", "close", "stop"]);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({ result: "ok", requests: 40, series: [{ elapsedMs: 1_500 }] });
      stubWorker((ask) => ask === "start" ? Response.json({ error: "Unknown scenario" }, { status: 400 }) : undefined);
      await expect(run()).rejects.toThrow("start returned HTTP 400: Unknown scenario");
      await expect(runAll(cloud(dir, { scenarios }), { dir, name: "api", setup: undefined }, [{ scenario: "a", overrides: { regions: ["ap-northeast-1"] } }], { format: "json" }))
        .rejects.toThrow("Invalid regions: Cloudflare has no regions of AWS");
    } finally {
      vi.unstubAllGlobals();
      credentials.mockRestore();
      log.mockRestore();
    }
  }, 10_000);

  it("starts once every region has the new version and goes on through a 404 while it spreads", async () => {
    const credentials = vi.spyOn(project, "readCredentials").mockResolvedValue({ url: "http://localhost", token: "fixture", deployed: "abc" });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const asked = stubWorker((ask, count) => {
      if (ask === "version" && count === 1) return new Response("<html>", { status: 404 });
      if (ask === "version" && count === 2) return Response.json({ ready: false });
      return (ask === "read" || ask === "start") && count === 1 ? new Response("<html>", { status: 404 }) : undefined;
    });
    try {
      await expect(runAll(cloud(dir, { scenarios }), { dir, name: "api", setup: undefined }, [{ scenario: "a" }], { format: "json" })).resolves.toBe(0);
      expect(asked.slice(0, 6)).toEqual(["version", "version", "version", "start", "start", "read"]);
      expect(error.mock.calls.flat()).toContain("Waiting for every region to have the new version");
    } finally {
      vi.unstubAllGlobals();
      for (const spy of [credentials, log, error]) spy.mockRestore();
    }
  }, 10_000);

  describe("of several scenarios", () => {
    const requests = ["a.js", "b.js", "c.js"].map((scenario) => ({ scenario }));
    let logins = 0;
    const ok: RunStatus = { ...sample, state: "done", reason: undefined };

    async function runWith(output: Output, ...answers: (() => RunStatus | Promise<RunStatus>)[]) {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const { send, requests: bodies } = canned(...answers);
      try {
        const code = await runAll(send, { dir, name: "api", setup: async () => ({ token: `token ${++logins}` }) }, requests, output);
        return { code, bodies, output: log.mock.calls.flat().join("\n") };
      } finally {
        for (const spy of [log, error]) spy.mockRestore();
      }
    }

    it("goes on after a failure and ends with one table and one report", async () => {
      const { code, bodies, output } = await runWith(
        {},
        () => sample,
        () => { throw new Rejected("Invalid regions"); },
        () => ok,
      );
      expect(code).toBe(2);
      expect(bodies.map(({ scenario }) => scenario)).toEqual(["a.js", "b.js", "c.js"]);
      expect(bodies.map(({ values }) => values?.token)).toEqual(["token 1", "token 2", "token 3"]);
      expect(output).toContain(`
scenario  result   requests  req/s  p50  p95  errors
a.js      aborted        40   20.0  2.0  5.0   7.50%
b.js      error           -      -    -    -       -
c.js      ok             40   20.0  2.0  5.0   7.50%
(response times in ms)

Report: `);
      expect(output).toMatch(/results\/api\/report\.md \(data: runs\.jsonl\)$/);
    });

    it("skips the others after a failure with failFast", async () => {
      const { code, output } = await runWith({ failFast: true }, () => ok, () => sample);
      expect(code).toBe(1);
      expect(output).toMatch(/a\.js +ok[^]*b\.js +aborted[^]*c\.js +not run/);
    });

    it("does not start the others after Ctrl+C or a lost connection", async () => {
      const interrupted = await runWith({}, async () => {
        process.emit("SIGINT", "SIGINT");
        return ok;
      });
      expect(interrupted.code).toBe(1);
      expect(interrupted.bodies).toHaveLength(1);
      expect(interrupted.output).toMatch(/b\.js +not run/);
      const lost = await runWith({}, async () => { throw new TypeError("fetch failed"); });
      expect(lost.code).toBe(2);
      expect(lost.bodies).toHaveLength(1);
    });
  });
});
