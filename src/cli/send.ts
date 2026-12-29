import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { Config } from "../config";
import { comment, headline, integer, ms, percent, plain } from "./markdown";
import { earlierRuns, endpointsOf, type RunRecord } from "./record";

export const DESTINATIONS = ["slack", "github", "datadog"] as const;
type Name = typeof DESTINATIONS[number];
/** Such as "slack", or "github:123" for a pull request. */
export type Destination = Name | `github:${number}`;
/** The name of a function in `send` of the config. */
const OWN = /^[a-z][a-z0-9_-]*$/;

/** Every destination in the config. */
export const CONFIGURED = "";
/** A destination, or the name of a function in `send` of the config. */
export type Choice = string;

const SITE = /^[\w-]+(\.[\w-]+)+$/;

export function checkSend(send: Config["send"]) {
  if (send === undefined) return;
  const wrong = Object.entries(send).find(([name, value]) => !DESTINATIONS.some((known) => known === name) && !(typeof value === "function" && OWN.test(name)));
  if (wrong !== undefined) throw new Error(`Unknown send.${wrong[0]}. Expected ${DESTINATIONS.join(", ")}, or a name in lowercase with your own function`);
  const keys: Record<Name, string[]> = { slack: ["webhook"], github: [], datadog: ["site"] };
  // A mistake here would send the results to the default destination.
  for (const name of DESTINATIONS) {
    const value: unknown = send[name];
    if (value === undefined) continue;
    if (typeof value !== "object" || value === null) throw new Error(`Expected send.${name} to be an object, such as {}`);
    const unknown = Object.keys(value).find((key) => !keys[name].includes(key));
    if (unknown !== undefined) throw new Error(`Unknown send.${name}.${unknown}`);
  }
  const { slack: { webhook } = {}, datadog: { site } = {} } = send;
  // The message leaves the value out: it may be the URL itself, which works like a password.
  if (webhook !== undefined && !(typeof webhook === "string" && /^[A-Za-z_]\w*$/.test(webhook))) {
    throw new Error("Expected send.slack.webhook to be the name of an environment variable, not the URL");
  }
  if (site !== undefined && !(typeof site === "string" && SITE.test(site))) throw new Error("Expected send.datadog.site to be a host such as datadoghq.eu");
}

/** `--send` takes a destination or nothing, which the parser of Node.js does not support. */
export const nameSend = (args: string[]) => args.map((arg, i) =>
  arg === "--send" && !/^(slack|github|datadog)(:|$)/.test(args[i + 1] ?? "") ? "--send=" : arg);

export function parseDestination(value: string): Choice {
  if (value === CONFIGURED) return value;
  const known = DESTINATIONS.find((name) => name === value);
  if (known) return known;
  const [, number] = /^github:([1-9]\d*)$/.exec(value) ?? [];
  if (number) return `github:${Number(number)}`;
  if (OWN.test(value)) return value;
  throw new Error(`Unknown --send ${value}. Expected ${DESTINATIONS.join(", ")}, github:<pull request> or a name in send of your config`);
}

/** Sends the runs `shown`. `runs` are all runs of the test, to compare with earlier ones. `missing` are the scenarios without a result, such as "cart: not run". */
type Post = (shown: RunRecord[], runs: RunRecord[], missing: string[]) => Promise<void>;

type Env = Record<string, string | undefined>;

function required(env: Env, name: string, destination: Name) {
  const value = env[name];
  if (!value) throw new Error(`Set ${name} in your environment for --send ${destination}`);
  return value;
}

/** Errors never have the URL or the headers, which may hold a key. */
async function request(url: string, { method = "POST", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown }) {
  const response = await fetch(url, {
    method, redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { "Content-Type": "application/json", "User-Agent": "edgeload", ...headers },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }).catch((error) => {
    throw new Error(error instanceof Error && error.name === "TimeoutError" ? "no response within 10 seconds" : "the connection failed");
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} ${text.replace(/\s+/g, " ").slice(0, 200)}`.trim());
  return text;
}

const mrkdwn = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\s+/g, " ");

const SLOWEST = 5;
/** An endpoint that never answered comes before the slow ones. */
const p95Of = ({ latencyMs }: Pick<RunRecord, "latencyMs">) => latencyMs?.p95 ?? Number.MAX_VALUE;

export function slackText(shown: RunRecord[], runs: RunRecord[], missing: string[] = []) {
  const [first] = shown;
  return [
    `*Load test of ${mrkdwn(first?.name ?? "")}*${first?.note ? ` (${mrkdwn(first.note)})` : ""}`,
    ...shown.flatMap((run) => {
      const endpoints = [...endpointsOf(run)].sort((a, b) => p95Of(b) - p95Of(a));
      return [
        `${run.result === "ok" ? ":white_check_mark:" : ":x:"} *${mrkdwn(run.scenario)}*: ${mrkdwn(headline(run, earlierRuns(run, runs)))}`,
        `      ${run.load}, ${integer(run.requests)} requests, p95 ${ms(run.latencyMs?.p95)} ms, errors ${percent(run.errorRate)}`,
        ...endpoints.slice(0, SLOWEST).map((one) => `      ${mrkdwn(one.name)}: p95 ${ms(one.latencyMs?.p95)} ms`),
        ...(endpoints.length > SLOWEST ? [`      and ${endpoints.length - SLOWEST} faster endpoints`] : []),
      ];
    }),
    ...missing.map((text) => `:x: ${mrkdwn(text)}`),
  ].join("\n");
}

function slack(env: Env, { webhook = "SLACK_WEBHOOK_URL" } = {}): Post {
  const url = required(env, webhook, "slack");
  if (!URL.canParse(url) || !url.startsWith("https://")) throw new Error(`${webhook} is not an https URL`);
  return async (shown, runs, missing) => { await request(url, { body: { text: slackText(shown, runs, missing) } }); };
}

/** GitHub takes 65,536 characters. */
const COMMENT_LIMIT = 65_000;

/** The output of the GitHub CLI, or nothing when it is missing, signed out or finds nothing. */
const gh = (args: string[]) => promisify(execFile)("gh", args, { timeout: 10_000 }).then(({ stdout }) => stdout.trim(), () => "");

/** The pull request of the workflow, or of the current branch on this computer. */
async function pullRequest(env: Env, given?: string) {
  const number = given ?? /^refs\/pull\/(\d+)\//.exec(env.GITHUB_REF ?? "")?.[1];
  if (env.GITHUB_REPOSITORY && number) return { repository: env.GITHUB_REPOSITORY, number };
  if (env.GITHUB_ACTIONS) return;
  const [, repository, found] = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)$/.exec(await gh(["pr", "view", ...(given ? [given] : []), "--json", "url", "--jq", ".url"])) ?? [];
  return repository && found ? { repository, number: found } : undefined;
}

const COMMENTS = `query ($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { comments(first: 100, after: $after) {
    nodes { fullDatabaseId body viewerDidAuthor }
    pageInfo { hasNextPage endCursor }
  } } }
}`;

/** The commit that started the workflow. GITHUB_SHA is a temporary merge in a pull request. */
async function headCommit({ GITHUB_EVENT_PATH: path, GITHUB_SERVER_URL: server = "https://github.com" }: Env, repository: string) {
  if (!path) return [];
  const sha: unknown = await readFile(path, "utf8").then((event) => JSON.parse(event).pull_request?.head?.sha).catch(() => undefined);
  return typeof sha === "string" ? [`Commit: [${sha.slice(0, 7)}](${server}/${repository}/commit/${sha})`] : [];
}

async function github(env: Env, given?: string): Promise<Post> {
  const token = env.GITHUB_TOKEN || (env.GITHUB_ACTIONS ? "" : await gh(["auth", "token"]));
  if (!token) throw new Error("Set GITHUB_TOKEN in your environment for --send github, or sign in with gh auth login");
  const pull = await pullRequest(env, given);
  if (!pull && given) throw new Error(`Could not find pull request ${given}. Set GITHUB_REPOSITORY to its owner/repository, or sign in with gh auth login`);
  // The same command can then also run for a branch without a pull request.
  if (!pull) return async () => { throw new Error("there is no pull request for this run. Set its number with --send github:123"); };
  const api = env.GITHUB_API_URL || "https://api.github.com";
  // On the same host as the REST API, so that the token of a GitHub Enterprise Server does not go to github.com.
  const graphql = env.GITHUB_GRAPHQL_URL || `${api.replace(/\/v3\/?$/, "")}/graphql`;
  const issues = `${api}/repos/${pull.repository}/issues`;
  const headers = { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const [owner, name] = pull.repository.split("/");

  /** The comment of an earlier run of the same test. Anyone can write the marker, so only a comment of this token counts. */
  async function earlier(marker: string, after?: string): Promise<string | undefined> {
    const { data, errors } = JSON.parse(await request(graphql, {
      headers, body: { query: COMMENTS, variables: { owner, name, number: Number(pull?.number), after } },
    }));
    if (errors?.length) throw new Error(String(errors[0].message));
    const { nodes, pageInfo } = data.repository.pullRequest.comments;
    const found = nodes.find(({ body, viewerDidAuthor }: { body: string; viewerDidAuthor: boolean }) => viewerDidAuthor && body.startsWith(marker));
    return found?.fullDatabaseId ?? (pageInfo.hasNextPage ? earlier(marker, pageInfo.endCursor) : undefined);
  }

  const commit = await headCommit(env, pull.repository);
  return async (shown, runs, missing) => {
    const marker = `<!-- edgeload ${encodeURIComponent(shown[0]?.name ?? "")} -->\n`;
    const facts = [...commit, ...(missing.length ? [`❌ Without a result: ${plain(missing.join(", "))}`] : [])];
    const body = marker + comment(shown, runs, facts, COMMENT_LIMIT);
    const id = await earlier(marker.trim());
    await request(id === undefined ? `${issues}/${pull.number}/comments` : `${issues}/comments/${id}`, { method: id === undefined ? "POST" : "PATCH", headers, body: { body } });
  };
}

const COUNT = 1;
const GAUGE = 3;
const HOUR = 60 * 60 * 1000;

export function datadogSeries(run: RunRecord) {
  const labels = Object.entries(run.labels).map(([key, value]) => `${key}:${value}`);
  const tags = [`test:${run.name}`, `scenario:${run.scenario}`, `result:${run.result}`, ...labels];
  const metric = (name: string, type: number, value: number, more: string[] = []) =>
    ({ metric: `edgeload.${name}`, type, points: [{ timestamp: Math.floor(Date.parse(run.endedAt) / 1000), value }], tags: [...tags, ...more] });
  const times = (prefix: string, latency: RunRecord["latencyMs"], more?: string[]) =>
    Object.entries(latency ?? {}).map(([key, value]) => metric(`${prefix}.${key}`, GAUGE, value, more));
  return [
    ...times("response_time", run.latencyMs),
    metric("requests", COUNT, run.requests),
    metric("requests_per_second", GAUGE, run.achievedRps),
    metric("error_rate", GAUGE, run.errorRate),
    ...Object.entries(run.errors).map(([kind, count]) => metric("errors", COUNT, count, [`kind:${kind}`])),
    ...endpointsOf(run).flatMap(({ name, latencyMs }) => times("endpoint.response_time", latencyMs, [`endpoint:${name}`])),
  ];
}

function datadog(env: Env, { site = env.DD_SITE || "datadoghq.com" } = {}): Post {
  const key = required(env, "DD_API_KEY", "datadog");
  if (!SITE.test(site)) throw new Error("DD_SITE must be a host such as datadoghq.eu");
  return async (shown) => {
    // Datadog drops older points without an error. The first scenarios of a long test can be too old when the last one ends.
    const recent = shown.filter(({ endedAt }) => Date.now() - Date.parse(endedAt) <= HOUR);
    // One request for each run stays below the size limit.
    for (const run of recent) await request(`https://api.${site}/api/v2/series`, { headers: { "DD-API-KEY": key }, body: { series: datadogSeries(run) } });
    if (recent.length < shown.length) throw new Error(`Datadog only takes results of the last hour${recent.length ? `, so ${shown.length - recent.length} of ${shown.length} were left out` : ""}`);
  };
}

const connect = (destination: string, env: Env, config: Config["send"]): Post | Promise<Post> => {
  const own = DESTINATIONS.some((name) => name === destination) || destination.startsWith("github:") ? undefined : config?.[destination];
  if (typeof own === "function") return async (shown, all, missing) => { await own(shown, { all, missing }); };
  if (own !== undefined || !/^(slack|datadog|github(:\d+)?)$/.test(destination)) throw new Error(`send.${destination} of your config is not a function`);
  if (destination === "slack") return slack(env, config?.slack);
  if (destination === "datadog") return datadog(env, config?.datadog);
  return github(env, destination.split(":")[1]);
};

/** Sends the runs to each destination and returns what failed. */
export type Send = (shown: RunRecord[], runs: RunRecord[], missing?: string[]) => Promise<string[]>;

/** Throws when a setting is missing, so that this shows before a test and not after it. */
export async function sendTo(choices: Choice[], config?: Config["send"], env: Env = process.env): Promise<Send> {
  const configured = Object.keys(config ?? {}).filter((name) => config?.[name]);
  if (choices.includes(CONFIGURED) && !configured.length) throw new Error("Name a destination, such as --send slack, or set send in your config");
  const names = [...new Set(choices.flatMap((choice): string[] => choice === CONFIGURED ? configured : [choice]))];
  const posts = await Promise.all(names.map(async (name) => ({ name, post: await connect(name, env, config) })));
  return async (shown, runs, missing = []) => {
    const failed: string[] = [];
    // One after another, so that github and github:123 for the same pull request update one comment.
    for (const { name, post } of posts) {
      await post(shown, runs, missing).catch((error) => { failed.push(`Could not send the results to ${name}: ${error instanceof Error ? error.message : error}`); });
    }
    return failed;
  };
}
