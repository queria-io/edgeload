import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { RunRecord } from "../../src/cli/record";
import { checkSend, sendTo } from "../../src/cli/send";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const latency = (p95: number) => ({ min: 1, mean: 3, p50: 2, p75: 3, p90: 4, p95, p99: 700, max: 900 });
const run = (startedAt: string, p95: number, more: Partial<RunRecord> = {}): RunRecord => {
  const totals = { requests: 1200, iterations: 600, droppedIterations: 0, restarts: 0, achievedRps: 20, latencyMs: latency(p95), errors: {}, responses: { under800ms: 1200, from800To1200ms: 0, from1200ms: 0 } };
  return {
    name: "search-api", scenario: "items", note: "", labels: {}, batch: startedAt, id: startedAt, startedAt, endedAt: startedAt.replace("00.000Z", "30.000Z"),
    result: "ok", load: "20/s for 1m", options: { rate: 20, duration: "1m" }, elapsedMs: 60_000, errorRate: 0, ...totals,
    distribution: [], regions: [{ region: "local", runners: 1, ...totals }], series: [],
    endpoints: [{ name: "GET /items/{id}", ...totals }, { name: "POST /orders", ...totals, latencyMs: latency(p95 + 50) }], ...more,
  };
};
const before = run("2026-01-01T00:00:00.000Z", 480);
const after = run("2026-01-02T00:00:00.000Z", 212, { note: "a <b> & c", labels: { version: "2" } });

function server(answer: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; method?: string; headers: Record<string, string>; body: any }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers as Record<string, string>, body: init.body && JSON.parse(String(init.body)) });
    return answer(String(url), init);
  });
  return calls;
}

it("sends a summary to Slack", async () => {
  const calls = server(() => new Response("ok"));
  const send = await sendTo(["slack"], undefined, { SLACK_WEBHOOK_URL: "https://hooks.test/secret" });
  const failed = run("2026-01-02T00:01:00.000Z", 9.5, { scenario: "cart", result: "failed", reason: "p95 9.5 ms > 5ms", endpoints: undefined as never });
  expect(await send([after, failed], [before, after, failed])).toEqual([]);
  expect(calls[0]).toMatchObject({ url: "https://hooks.test/secret", method: "POST" });
  expect(calls[0]?.body).toEqual({ text: [
    "*Load test of search-api* (a &lt;b&gt; &amp; c)",
    ":white_check_mark: *items*: p95 is 212 ms, 268 ms faster than before",
    "      20/s for 1m, 1,200 requests, p95 212 ms, errors 0.00%",
    "      POST /orders: p95 262 ms",
    "      GET /items/{id}: p95 212 ms",
    ":x: *cart*: failed: p95 9.5 ms &gt; 5ms",
    "      20/s for 1m, 1,200 requests, p95 9.5 ms, errors 0.00%",
  ].join("\n") });
});

const actions = { GITHUB_ACTIONS: "true", GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/api", GITHUB_REF: "refs/pull/7/merge" };

/** Keeps the comments of a pull request, 100 to a page. */
function gitHub(comments: { fullDatabaseId: string; body: string; viewerDidAuthor: boolean }[] = []) {
  const calls = server((url, { method, body }) => {
    if (!url.endsWith("/graphql")) {
      const comment = { fullDatabaseId: "8111592734", body: JSON.parse(String(body)).body, viewerDidAuthor: true };
      if (url.endsWith("/comments")) comments.push(comment);
      return Response.json({});
    }
    const start = Number(JSON.parse(String(body)).variables.after ?? 0);
    const pageInfo = { hasNextPage: comments.length > start + 100, endCursor: String(start + 100) };
    return Response.json({ data: { repository: { pullRequest: { comments: { nodes: comments.slice(start, start + 100), pageInfo } } } } });
  });
  return { calls, writes: () => calls.filter(({ url }) => !url.endsWith("/graphql")).map(({ method, url }) => `${method} ${url.replace("https://api.github.com/repos/acme/", "")}`) };
}

it("comments on the pull request once and updates only its own comment", async () => {
  const others = Array.from({ length: 101 }, (_, id) => ({ fullDatabaseId: String(id), body: "<!-- edgeload search-api --> not yours", viewerDidAuthor: false }));
  const { calls, writes } = gitHub(others);
  const send = await sendTo(["github"], undefined, actions);
  expect(await send([before], [before])).toEqual([]);
  expect(calls.at(-1)?.body.body).toBe([
    "<!-- edgeload search-api -->", "### Load test of search-api", "",
    "| Scenario | Result | p95 (ms) | Errors | Requests |", "| --- | --- | --- | --- | --- |", "| items | ✅ ok | 480 | 0.00% | 1,200 |", "",
    "<details>", "<summary>Details</summary>", "", "## Runs",
  ].join("\n") + calls.at(-1)?.body.body.split("## Runs")[1]);
  expect(calls.at(-1)?.body.body).toMatch(/\| GET \/items\/\{id\} \|[^]*\n\n<\/details>$/);
  expect(await send([after], [before, after])).toEqual([]);
  expect(calls.at(-1)?.body.body).toContain("| items | ✅ ok | 212 | 480 | 0.00% | 1,200 |");
  expect(writes()).toEqual(["POST api/issues/7/comments", "PATCH api/issues/comments/8111592734"]);
  expect(calls.every(({ headers }) => headers.Authorization === "Bearer secret")).toBe(true);
});

it("summarizes only the latest of several tests in the comment", async () => {
  const { calls } = gitHub();
  await (await sendTo(["github"], undefined, actions))([before, after], [before, after]);
  const [summary, folded] = calls.at(-1)?.body.body.split("<details>");
  expect(summary).toContain("a \\<b\\> & c");
  expect(summary.match(/\| items \|/g)).toHaveLength(1);
  expect(folded).toContain("| 2026-01-01 00:00 | items |");
  expect(folded.match(/### items/g)).toHaveLength(1);
});

it.each([20, 400, 3_000])("fits %i scenarios in a comment", async (count) => {
  const { calls } = gitHub();
  const long = Array.from({ length: count }, (_, i) => run("2026-01-02T00:00:00.000Z", 1, { scenario: `s${i}` }));
  await (await sendTo(["github"], undefined, actions))(long, long);
  const { body } = calls.at(-1)?.body;
  expect(body.length).toBeLessThan(65_536);
  expect(body).toMatch(count > 20 ? /too long for a comment\./ : /<\/details>$/);
  expect(body.includes("<details>")).toBe(body.endsWith("</details>"));
});

it("links the commit of the pull request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "edgeload-event-"));
  try {
    const GITHUB_EVENT_PATH = join(dir, "event.json");
    await writeFile(GITHUB_EVENT_PATH, JSON.stringify({ pull_request: { head: { sha: "0123456789abcdef" } } }));
    const { calls } = gitHub();
    await (await sendTo(["github"], undefined, { ...actions, GITHUB_EVENT_PATH }))([after], [after]);
    expect(calls.at(-1)?.body.body).toContain("Commit: [0123456](https://github.com/acme/api/commit/0123456789abcdef)");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("sends the token only to the GitHub server of the API", async () => {
  const { calls } = gitHub();
  await (await sendTo(["github"], undefined, { ...actions, GITHUB_API_URL: "https://git.test/api/v3" }))([after], [after]);
  expect(calls.map(({ url }) => url)).toEqual(["https://git.test/api/graphql", "https://git.test/api/v3/repos/acme/api/issues/7/comments"]);
});

it("says which scenarios have no result", async () => {
  const { calls } = gitHub();
  const send = await sendTo(["slack", "github"], undefined, { ...actions, SLACK_WEBHOOK_URL: "https://hooks.test/secret" });
  await send([after], [after], [{ title: "cart", result: "error" }, { title: "a_b", result: "not run" }]);
  expect(calls[0]?.body.text).toMatch(/\n:x: cart: error\n:x: a_b: not run$/);
  expect(calls.at(-1)?.body.body).toContain("❌ Without a result: cart: error, a\\_b: not run");
});

it("shows an endpoint without a response first in Slack", async () => {
  const calls = server(() => new Response("ok"));
  const [first] = after.endpoints;
  const endpoints = [...Array.from({ length: 6 }, (_, i) => ({ ...first!, name: `GET /${i}` })), { ...first!, name: "GET /down", latencyMs: null }];
  await (await sendTo(["slack"], undefined, { SLACK_WEBHOOK_URL: "https://hooks.test/secret" }))([{ ...after, endpoints }], []);
  expect(calls[0]?.body.text).toMatch(/errors 0\.00%\n      GET \/down: p95 – ms\n/);
});

it("writes one comment when two destinations are the same pull request", async () => {
  const { writes } = gitHub();
  expect(await (await sendTo(["", "github:7"], { github: {} }, actions))([after], [after])).toEqual([]);
  expect(writes()).toEqual(["POST api/issues/7/comments", "PATCH api/issues/comments/8111592734"]);
});

it("sends metrics to Datadog, unless they are too old for it", async () => {
  vi.useFakeTimers({ now: new Date("2026-01-02T00:05:00.000Z"), toFake: ["Date"] });
  const calls = server(() => Response.json({ errors: [] }, { status: 202 }));
  const send = await sendTo(["datadog"], undefined, { DD_API_KEY: "secret", DD_SITE: "datadoghq.eu" });
  expect(await send([{ ...after, errors: { timeout: 3 } }], [])).toEqual([]);
  expect(calls[0]).toMatchObject({ url: "https://api.datadoghq.eu/api/v2/series", headers: { "DD-API-KEY": "secret" } });
  const tags = ["test:search-api", "scenario:items", "result:ok", "version:2"];
  const points = (value: number) => [{ timestamp: 1767312030, value }];
  expect(calls[0]?.body.series).toEqual(expect.arrayContaining([
    { metric: "edgeload.response_time.p95", type: 3, points: points(212), tags },
    { metric: "edgeload.requests", type: 1, points: points(1200), tags },
    { metric: "edgeload.errors", type: 1, points: points(3), tags: [...tags, "kind:timeout"] },
    { metric: "edgeload.endpoint.response_time.p95", type: 3, points: points(262), tags: [...tags, "endpoint:POST /orders"] },
  ]));
  expect(await send([before], [])).toEqual(["Could not send the results to datadog: Datadog only takes results of the last hour"]);
  expect(calls).toHaveLength(1);
  // The other scenarios of a long test still arrive.
  expect(await send([before, after], [])).toEqual(["Could not send the results to datadog: Datadog only takes results of the last hour, so 1 of 2 were left out"]);
  expect(calls).toHaveLength(2);
});

it("says what failed without the keys, and still sends to the others", async () => {
  const calls = server((url) => {
    if (url.includes("hooks.test")) throw new TypeError(`Failed to fetch ${url}`);
    return url.includes("github") ? Response.json({ message: "Resource not accessible by integration" }, { status: 403 }) : Response.json({}, { status: 202 });
  });
  const recent = { ...after, endedAt: new Date().toISOString() };
  const failed = await (await sendTo(["slack", "github", "datadog"], undefined, { ...actions, SLACK_WEBHOOK_URL: "https://hooks.test/secret", DD_API_KEY: "secret" }))([recent], [recent]);
  expect(failed).toEqual([
    "Could not send the results to slack: the connection failed",
    'Could not send the results to github: HTTP 403 {"message":"Resource not accessible by integration"}',
  ]);
  expect(calls.some(({ url }) => url === "https://api.datadoghq.com/api/v2/series")).toBe(true);
});

it("needs the keys before the test", async () => {
  await expect(sendTo(["slack"], undefined, {})).rejects.toThrow("Set SLACK_WEBHOOK_URL in your environment for --send slack");
  await expect(sendTo(["slack"], undefined, { SLACK_WEBHOOK_URL: "secret" })).rejects.toThrow(/^SLACK_WEBHOOK_URL is not an https URL$/);
  await expect(sendTo(["github"], undefined, { ...actions, GITHUB_TOKEN: "" })).rejects.toThrow("Set GITHUB_TOKEN");
  await expect(sendTo(["datadog"], undefined, { DD_API_KEY: "secret", DD_SITE: "evil.test/x" })).rejects.toThrow("DD_SITE");
});

it("only warns without a pull request, and takes its number", async () => {
  const { calls } = gitHub();
  const push = { ...actions, GITHUB_REF: "refs/heads/main" };
  expect(await (await sendTo(["github"], undefined, push))([after], [after])).toEqual([expect.stringContaining("there is no pull request for this run")]);
  expect(calls).toEqual([]);
  expect(await (await sendTo(["github:12"], undefined, push))([after], [after])).toEqual([]);
  expect(calls.at(-1)?.url).toBe("https://api.github.com/repos/acme/api/issues/12/comments");
});

it("finds the pull request of the branch with the GitHub CLI", async () => {
  const bin = await mkdtemp(join(tmpdir(), "edgeload-gh-"));
  const path = process.env.PATH;
  try {
    await writeFile(join(bin, "gh"), '#!/bin/sh\n[ "$1" = auth ] && echo from-gh || echo https://github.com/acme/web/pull/34\n', { mode: 0o755 });
    process.env.PATH = `${bin}:${path}`;
    const { calls } = gitHub();
    expect(await (await sendTo(["github"], undefined, {}))([after], [after])).toEqual([]);
    expect(calls.at(-1)).toMatchObject({ url: "https://api.github.com/repos/acme/web/issues/34/comments", headers: { Authorization: "Bearer from-gh" } });
  } finally {
    process.env.PATH = path;
    await rm(bin, { recursive: true, force: true });
  }
});

it("needs the repository of a given number before the test", async () => {
  const path = process.env.PATH;
  try {
    // Without the GitHub CLI.
    process.env.PATH = "";
    await expect(sendTo(["github:12"], undefined, { GITHUB_TOKEN: "secret" })).rejects.toThrow("Could not find pull request 12. Set GITHUB_REPOSITORY");
    await expect(sendTo(["github:12"], undefined, { GITHUB_TOKEN: "secret", GITHUB_REPOSITORY: "acme/api" })).resolves.toBeTypeOf("function");
  } finally {
    process.env.PATH = path;
  }
});

it("sends to the destinations of the config", async () => {
  const calls = server(() => Response.json({}));
  const config = { slack: { webhook: "SLACK_URL_PERF" }, datadog: { site: "datadoghq.eu" } };
  const env = { SLACK_URL_PERF: "https://hooks.test/perf", DD_API_KEY: "secret" };
  const recent = { ...after, endedAt: new Date().toISOString() };
  expect(await (await sendTo(["", "slack"], config, env))([recent], [recent])).toEqual([]);
  expect(calls.map(({ url }) => url)).toEqual(["https://hooks.test/perf", "https://api.datadoghq.eu/api/v2/series"]);
  await expect(sendTo([""], undefined, env)).rejects.toThrow("Name a destination");
  await expect(sendTo(["slack"], config, {})).rejects.toThrow("Set SLACK_URL_PERF");
  expect(() => checkSend({ slack: { webhook: "https://hooks.test/perf" } })).toThrow(/^Expected send\.slack\.webhook to be the name of an environment variable, not the URL$/);
  expect(() => checkSend({ slack: "SLACK_URL_PERF" } as never)).toThrow("Expected send.slack to be an object");
  expect(() => checkSend({ slack: { webhok: "SLACK_URL_PERF" } } as never)).toThrow("Unknown send.slack.webhok");
  expect(() => checkSend({ mail: {} } as never)).toThrow("Unknown send.mail");
  expect(() => checkSend({ datadog: { site: "https://x" } })).toThrow("send.datadog.site");
});

it("sends the texts of the user", async () => {
  const { calls } = gitHub();
  const texts = { slack: () => "mine", comment: ({ latest }: { latest: { previous?: RunRecord }[] }) => `before: ${latest[0]?.previous?.latencyMs?.p95}` };
  await (await sendTo(["slack", "github"], undefined, { ...actions, SLACK_WEBHOOK_URL: "https://hooks.test/secret" }, texts))([after], [before, after]);
  expect(calls[0]?.body).toEqual({ text: "mine" });
  expect(calls.at(-1)?.body.body).toBe("<!-- edgeload search-api -->\nbefore: 480");
});
