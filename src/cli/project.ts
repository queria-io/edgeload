import { randomBytes } from "node:crypto";
import { appendFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { BINDINGS, type Options } from "../protocol";
import { validateHost } from "./guard";

const CONFIG = "edgeload.json";

export async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

/** Paths of the scenario files by name: the path in the project. */
export type Scenarios = Record<string, string>;

/** The project that has the scenarios, and their names in the order given. */
export async function openProject(paths: string[]) {
  const [first, ...others] = await Promise.all(paths.length ? paths.map(findProject) : [findProject()]);
  if (!first || others.some(({ dir }) => dir !== first.dir)) throw new Error(`The scenarios must share one ${CONFIG}`);
  const files = paths.length ? paths.map((path) => resolve(path)) : [join(first.dir, "scenario.js")];
  const names = files.map((path) => relative(first.dir, path).replaceAll("\\", "/"));
  const scenarios: Scenarios = Object.fromEntries(names.map((name, i) => [name, files[i] ?? name]));
  return { ...first, scenarios, names };
}

export async function findProject(scenario?: string) {
  let dir = scenario ? dirname(resolve(scenario)) : process.cwd();
  for (;;) {
    const config = await readOptional(join(dir, CONFIG));
    if (config !== undefined) return { dir, config };
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`Could not find ${CONFIG}`);
    dir = parent;
  }
}

export interface Config {
  name: string;
  hosts: string[];
  /** Cloudflare account to deploy to. Default: CLOUDFLARE_ACCOUNT_ID, or the account Wrangler picks. */
  accountId?: string;
  /** Environment variables to pass to the scenario, uploaded as Worker secrets. */
  secrets: string[];
}

const RESERVED: readonly string[] = [
  ...Object.values(BINDINGS).map(({ binding }) => binding),
  "EDGELOAD_TOKEN", "ALLOWED_HOSTS", "SCENARIO_SECRETS", "DEPLOYED",
];

export function parseConfig(input: string): Config {
  const { name, hosts, accountId, secrets = [] } = JSON.parse(input) ?? {};
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
      !Array.isArray(hosts) || !hosts.length ||
      !hosts.every((host: unknown) => typeof host === "string" && /^[a-z0-9.-]+$/i.test(host))) {
    throw new Error(`Expected a Worker name and a nonempty list of hostnames in ${CONFIG}`);
  }
  if (accountId !== undefined && !(typeof accountId === "string" && /^[0-9a-f]{32}$/i.test(accountId))) {
    throw new Error(`Expected accountId in ${CONFIG} to be a Cloudflare account ID (32 hexadecimal characters)`);
  }
  if (!Array.isArray(secrets) || !secrets.every((secret: unknown) =>
    typeof secret === "string" && /^[A-Za-z_]\w*$/.test(secret) && !RESERVED.includes(secret))) {
    throw new Error(`Expected secrets in ${CONFIG} to be names of environment variables, other than ${RESERVED.join(", ")}`);
  }
  return { name, hosts, accountId, secrets };
}

export function readSecrets({ secrets }: Config, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const missing = secrets.filter((name) => !env[name]);
  if (missing.length) throw new Error(`Set ${missing.join(", ")} in your environment (listed in secrets in ${CONFIG})`);
  return Object.fromEntries(secrets.map((name) => [name, env[name] ?? ""]));
}

export async function ensureVerificationToken(dir: string) {
  const ignorePath = join(dir, ".gitignore");
  const ignore = (await readOptional(ignorePath)) ?? "";
  if (ignore.trimEnd().split(/\r?\n/).at(-1) !== ".edgeload/") {
    await appendFile(ignorePath, (ignore && !ignore.endsWith("\n") ? "\n" : "") + ".edgeload/\n");
  }

  const out = join(dir, ".edgeload");
  const path = join(out, "verify-token");
  let token = await readOptional(path);
  if (token === undefined) {
    await mkdir(out, { recursive: true });
    const scratch = await mkdtemp(join(out, "verify-"));
    try {
      const pending = join(scratch, "verify-token");
      token = randomBytes(16).toString("hex");
      await writeFile(pending, token + "\n", { mode: 0o600 });
      // Publish a complete token without overwriting one from another invocation.
      try {
        await link(pending, path);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        token = await readFile(path, "utf8");
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  token = token.trim();
  if (!/^(?:[0-9a-f]{2}){16,}$/i.test(token)) throw new Error(`Invalid verification token in ${path}`);
  return token;
}

export interface Credentials {
  url?: string;
  token?: string;
  /** Identifies each scenario of the last deploy by name; see `fingerprints` in deploy.ts. */
  deployed?: Record<string, string>;
}

export async function readCredentials(dir: string) {
  const input = await readOptional(join(dir, ".edgeload", "credentials.json"));
  return JSON.parse(input ?? "{}") as Credentials;
}

export async function init(dir: string, url = "https://api.example.com/") {
  const target = new URL(url);
  const host = validateHost(target.hostname);
  if (!host.ok) throw new Error(`${target.hostname}: ${host.reason}`);
  await mkdir(dir, { recursive: true });
  const configPath = join(dir, CONFIG);
  const scenarioPath = join(dir, "scenario.js");
  for (const path of [configPath, scenarioPath]) {
    if (await readOptional(path) !== undefined) throw new Error(`${basename(path)} already exists`);
  }
  await ensureVerificationToken(dir);
  await writeFile(configPath, configFor("edgeload", host.host), { flag: "wx" });
  await writeFile(scenarioPath, scenarioFor(target, { rate: 1, duration: "30s" }), { flag: "wx" });
}

const configFor = (name: string, host: string) => JSON.stringify({ name, hosts: [host] }, null, 2) + "\n";

const scenarioFor = (url: URL, { rate, duration }: Options) => `export const options = { rate: ${rate}, duration: ${JSON.stringify(duration)} };

export default async (http) => {
  await http.get(${JSON.stringify(url.href)});
};
`;

/** The project behind `edgeload <url>`. One for all URLs, so that only one Worker is left in the account. */
export async function urlProject(url: string, dir = join(homedir(), ".edgeload", "url")) {
  const target = new URL(url);
  const host = validateHost(target.hostname);
  if (!host.ok) throw new Error(`${target.hostname}: ${host.reason}`);
  await mkdir(dir, { recursive: true });
  const config = configFor("edgeload-url", host.host);
  const scenario = join(dir, "scenario.js");
  await writeFile(join(dir, CONFIG), config);
  await writeFile(scenario, scenarioFor(target, { rate: 10, duration: "10s" }));
  return { dir, config, scenarios: { "scenario.js": scenario } };
}
