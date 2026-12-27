import { appendFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build, type BuildOptions } from "esbuild";
import type { Config } from "../config";
import { BINDINGS } from "../protocol";
import { validate } from "../worker/options";
import { checkSend } from "./send";

const CONFIGS = ["edgeload.config.ts", "edgeload.config.js", "edgeload.config.mts", "edgeload.config.mjs"];

/** Where this package is installed. */
export const ROOT = dirname(createRequire(import.meta.url).resolve("edgeload/package.json"));

/** How a config is bundled, so that it runs in the Worker and here. */
export const BUNDLE = {
  bundle: true, format: "esm", target: "es2022", conditions: ["workerd", "worker", "browser"],
  // `import { defineConfig } from "edgeload"` works without installing the package.
  alias: { edgeload: join(ROOT, "src/config.ts") },
} satisfies BuildOptions;

export async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
}

/** A config with its defaults filled in. */
export interface Settings {
  /** Name of the Worker. */
  name: string;
  hosts: string[];
  accountId?: string;
  secrets: string[];
  send?: Config["send"];
  report?: string;
}

export interface Project {
  dir: string;
  file: string;
  /** Name of the test. */
  name: string;
  settings: Settings;
  /** Names of the scenarios, in the order of the config. */
  scenarios: string[];
  setup: Config["setup"];
  config: Pick<Config, "scenarios">;
  /** The bundled config, to tell whether it has changed. */
  code: string;
}

const RESERVED: readonly string[] = [
  ...Object.values(BINDINGS).map(({ binding }) => binding),
  "EDGELOAD_TOKEN", "ALLOWED_HOSTS", "SCENARIO_SECRETS", "DEPLOYED",
];

/** The nearest config, from the current directory up. */
export async function findConfig(start = process.cwd()): Promise<string> {
  const files = await readdir(start);
  const file = CONFIGS.find((name) => files.includes(name));
  if (file) return join(start, file);
  if (files.includes("edgeload.json")) {
    throw new Error("edgeload.json is no longer used. Move it and your scenarios to edgeload.config.ts (see https://edgeload.udus.dev/scenarios)");
  }
  const parent = dirname(start);
  if (parent === start) throw new Error("Could not find edgeload.config.ts. Create one with edgeload init, or give a URL");
  return findConfig(parent);
}

export async function openProject(path?: string): Promise<Project> {
  const file = path ? resolve(path) : await findConfig();
  const { outputFiles } = await build({
    ...BUNDLE, entryPoints: [file], write: false, logLevel: "silent",
    // Leaves out the comments with file paths, which differ between checkouts.
    minify: true, legalComments: "none",
  });
  const code = outputFiles.map(({ text }) => text).join("");
  const { default: config } = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return { dir: dirname(file), file, code, config, ...readConfig(config) };
}

/** The prefix keeps a test from replacing another Worker of the user. */
const workerName = (name = "edgeload") =>
  (/^edgeload(-|$)/.test(name) ? name : `edgeload-${name}`).replaceAll(".", "-").slice(0, 63).replace(/-+$/, "");

export function readConfig(config: Config): Pick<Project, "name" | "settings" | "scenarios" | "setup"> {
  const { setup, name, hosts = [], accountId, secrets = [], send, report, scenarios } = config ?? {};
  if (name !== undefined && !(typeof name === "string" && /^[a-z0-9][a-z0-9.-]*$/.test(name))) {
    throw new Error("Expected name to have only lowercase letters, digits, dots and hyphens");
  }
  if (!Array.isArray(hosts) || !hosts.every((host: unknown) => typeof host === "string" && /^[a-z0-9.-]+$|^\[[0-9a-f:.]+\]$/i.test(host))) {
    throw new Error("Expected hosts to be a list of hostnames");
  }
  if (accountId !== undefined && !(typeof accountId === "string" && /^[0-9a-f]{32}$/i.test(accountId))) {
    throw new Error("Expected accountId to be a Cloudflare account ID (32 hexadecimal characters)");
  }
  if (!Array.isArray(secrets) || !secrets.every((secret: unknown) =>
    typeof secret === "string" && /^[A-Za-z_]\w*$/.test(secret) && !RESERVED.includes(secret))) {
    throw new Error(`Expected secrets to be names of environment variables, other than ${RESERVED.join(", ")}`);
  }
  checkSend(send);
  if (report !== undefined && (typeof report !== "string" || !report)) throw new Error("Expected report to be the path of a file, such as \"./report.ts\"");
  if (setup !== undefined && typeof setup !== "function") throw new Error("Expected setup to be a function");
  if (!scenarios || typeof scenarios !== "object" || !Object.keys(scenarios).length) {
    throw new Error("Expected the config to export scenarios as its default export");
  }
  const urlHosts = Object.entries(scenarios).flatMap(([scenario, { url, headers, check, run, ...options }]) => {
    try {
      validate(options);
      if ((url === undefined) === (run === undefined)) throw new Error("Expected either url or run");
      if (run && headers) throw new Error("Set the headers of each request in run");
      if (run && check) throw new Error("Set the check of each request in run");
      if (check !== undefined && typeof check !== "function") throw new Error("Expected check to be a function");
      if (run !== undefined && typeof run !== "function") throw new Error("Expected run to be a function");
      return url === undefined ? [] : [new URL(url).hostname];
    } catch (error) {
      throw new Error(`Scenario ${scenario}: ${error instanceof Error ? error.message : error}`);
    }
  });
  const allHosts = [...new Set([...hosts, ...urlHosts])];
  if (!allHosts.length) throw new Error("Expected hosts to list the hostnames that run sends requests to");
  return { name: name ?? allHosts[0] ?? "", settings: { name: workerName(name), hosts: allHosts, accountId, secrets, ...(send && { send }), ...(report && { report }) }, setup, scenarios: Object.keys(scenarios) };
}

export function readSecrets({ secrets }: Pick<Settings, "secrets">, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const missing = secrets.filter((name) => !env[name]);
  if (missing.length) throw new Error(`Set ${missing.join(", ")} in your environment (listed in secrets in your config)`);
  return Object.fromEntries(secrets.map((name) => [name, env[name] ?? ""]));
}

/** Where edgeload keeps what it has created. Not for the repository. */
export async function ensureStateDir(dir: string) {
  const ignorePath = join(dir, ".gitignore");
  const ignore = (await readOptional(ignorePath)) ?? "";
  if (ignore.trimEnd().split(/\r?\n/).at(-1) !== ".edgeload/") {
    await appendFile(ignorePath, (ignore && !ignore.endsWith("\n") ? "\n" : "") + ".edgeload/\n");
  }
  const out = join(dir, ".edgeload");
  await mkdir(out, { recursive: true });
  return out;
}

export interface Credentials {
  url?: string;
  token?: string;
  /** Where the Worker is. */
  accountId?: string;
  /** Identifies what the last deploy uploaded; see `fingerprint` in deploy.ts. */
  deployed?: string;
}

export async function readCredentials(dir: string) {
  const input = await readOptional(join(dir, ".edgeload", "credentials.json"));
  return JSON.parse(input ?? "{}") as Credentials;
}

export async function init(dir: string, url = "https://api.example.com/") {
  const target = new URL(url).href;
  await mkdir(dir, { recursive: true });
  const existing = (await readdir(dir)).find((name) => CONFIGS.includes(name));
  if (existing) throw new Error(`${existing} already exists`);
  await writeFile(join(dir, "edgeload.config.ts"), `import { defineConfig } from "edgeload";

export default defineConfig({
  name: ${JSON.stringify(new URL(url).hostname.replace(/^\W+|\W+$/g, "").replace(/[^a-z0-9.-]+/g, "-"))},
  scenarios: {
    example: { url: ${JSON.stringify(target)}, rate: 1, duration: "30s" },
  },
});
`, { flag: "wx" });
}

/** The project behind `edgeload <url>`. One for all URLs, so that --on leaves only one Worker or function in the account. */
export async function urlProject(url: string, dir = join(homedir(), ".edgeload", "url")) {
  const target = new URL(url);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "edgeload.config.js");
  await writeFile(file, `export default {
  name: "edgeload-url",
  scenarios: {
    // The headers come with each run, so that no token is saved here.
    url: { url: ${JSON.stringify(target.href)}, headers: ({ headers }) => headers, rate: 10, duration: "10s" },
  },
};
`);
  return { ...await openProject(file), name: target.hostname };
}
