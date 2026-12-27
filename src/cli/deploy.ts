import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build, type BuildOptions, type Plugin } from "esbuild";
import { version } from "../../package.json";
import { BINDINGS, SCENARIOS_MODULE } from "../protocol";
import { validateHost, verifyTargets } from "./guard";
import { ensureVerificationToken, parseConfig, readCredentials, readOptional, readSecrets, type Config, type Credentials, type Scenarios } from "./project";

/** Fixed, so that a release behaves the same whenever it is deployed. */
const COMPATIBILITY_DATE = "2026-12-01";

export function wranglerConfig({ name, accountId, secrets }: Config, allowed: string[], deployed: string) {
  const bindings = Object.values(BINDINGS);
  return {
    name, ...(accountId && { account_id: accountId }), main: "worker.js", compatibility_date: COMPATIBILITY_DATE,
    durable_objects: { bindings: bindings.map(({ binding, className }) => ({ name: binding, class_name: className })) },
    migrations: [...new Set(bindings.map(({ since }) => since))].map((tag) => ({
      tag, new_sqlite_classes: bindings.filter(({ since }) => since === tag).map(({ className }) => className),
    })),
    vars: { ALLOWED_HOSTS: allowed.join(","), SCENARIO_SECRETS: secrets.join(","), DEPLOYED: deployed },
    observability: { enabled: true },
  };
}

/** The module that gives the Worker its scenarios by name. */
export const scenariosModule = (scenarios: Scenarios) => [
  ...Object.values(scenarios).map((path, i) => `import * as s${i} from ${JSON.stringify(resolve(path))};`),
  `export const scenarios = {${Object.keys(scenarios).map((name, i) => `${JSON.stringify(name)}: s${i}`).join(", ")}};`,
].join("\n");

const scenariosPlugin = (scenarios: Scenarios): Plugin => ({
  name: SCENARIOS_MODULE,
  setup({ onResolve, onLoad }) {
    onResolve({ filter: new RegExp(`^${SCENARIOS_MODULE}$`) }, ({ path }) => ({ path, namespace: SCENARIOS_MODULE }));
    onLoad({ filter: /.*/, namespace: SCENARIOS_MODULE }, () => ({ contents: scenariosModule(scenarios), resolveDir: process.cwd() }));
  },
});

export function bundleOptions(entry: string, scenarios: Scenarios, outfile: string): BuildOptions {
  return {
    entryPoints: [entry], outfile, bundle: true, format: "esm", target: "es2022",
    conditions: ["workerd", "worker", "browser"], plugins: [scenariosPlugin(scenarios)],
    external: ["cloudflare:workers"],
  };
}

export function captureDeployUrl(output: string, name: string) {
  const urls = output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev(?![\w.:-])/gi) ?? [];
  return urls.find((url) => new URL(url).hostname.startsWith(`${name}.`));
}

/** Where the output of Wrangler goes. "ignore" and "pipe" also keep it from asking questions. */
type Stdout = "inherit" | "stderr" | "pipe" | "ignore";

function wranglerProcess(args: string[], cwd: string, stdout: Stdout, env?: NodeJS.ProcessEnv) {
  const pkg = createRequire(import.meta.url).resolve("wrangler/package.json");
  return spawn(process.execPath, [join(dirname(pkg), "bin/wrangler.js"), ...args], {
    cwd, env: { ...process.env, ...env },
    stdio: stdout === "pipe" || stdout === "ignore" ? ["ignore", stdout, "ignore"] : ["inherit", stdout === "stderr" ? 2 : "inherit", "inherit"],
  });
}

/** The API token from the environment, or the one `wrangler login` saved. */
async function apiToken(cwd: string) {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  const child = wranglerProcess(["auth", "token", "--json"], cwd, "pipe");
  const closed = once(child, "close");
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const [code] = await closed;
  return code === 0 ? parseAuthToken(output) : undefined;
}

/** Opens the browser to log in, if there is someone to do it. */
async function login(cwd: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) return;
  console.error("Log in to Cloudflare to send requests from your own account");
  const [code] = await once(wranglerProcess(["login"], cwd, "stderr"), "close");
  return code === 0 ? apiToken(cwd) : undefined;
}

export function parseAuthToken(output: string): string | undefined {
  try {
    const { token } = JSON.parse(output.slice(output.indexOf("{")));
    return typeof token === "string" ? token : undefined;
  } catch { return; }
}

/** Changes when a scenario, the project config, a secret or the edgeload version does. */
export async function fingerprints(config: string, scenarios: Scenarios) {
  const entries = Object.entries(scenarios).map(async ([name, path]) => [name, await fingerprint(config, path)] as const);
  return Object.fromEntries(await Promise.all(entries));
}

async function fingerprint(config: string, scenario: string) {
  const project = parseConfig(config);
  const { outputFiles } = await build({
    entryPoints: [scenario], write: false, bundle: true, format: "esm", target: "es2022",
    conditions: ["workerd", "worker", "browser"], external: ["cloudflare:workers"],
    // Leaves out the comments with file paths, which differ between checkouts.
    minify: true, legalComments: "none",
  });
  const hash = createHash("sha256").update(JSON.stringify([version, project, readSecrets(project)]));
  for (const file of outputFiles) hash.update(file.contents);
  return hash.digest("hex");
}

/** Whether the last deploy has all these scenarios as they are now. It may have others too. */
export async function isDeployed(dir: string, config: string, scenarios: Scenarios) {
  const { deployed } = await readCredentials(dir);
  return Object.entries(await fingerprints(config, scenarios)).every(([name, hash]) => deployed?.[name] === hash);
}

/** A new workers.dev address or version takes a few seconds to arrive. Until then, the previous deploy may answer. */
export async function waitUntilReady(url: string, token: string, deployed: string, { attempts = 30, intervalMs = 2000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (i) await delay(intervalMs);
    try {
      const response = await fetch(new URL("/health", url), {
        redirect: "error", signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok && await response.text() === deployed) return;
    } catch { /* The address does not resolve yet. */ }
  }
  throw new Error(`${url} did not become ready. Run edgeload deploy again`);
}

export async function deploy(dir: string, input: string, scenarios: Scenarios, { quiet = false } = {}) {
  const config = parseConfig(input);
  const { name, hosts } = config;
  const scenarioSecrets = readSecrets(config);
  const verifyToken = await ensureVerificationToken(dir);
  const { allowed, rejected } = await verifyTargets(hosts, {
    verifyToken, accountId: config.accountId ?? process.env.CLOUDFLARE_ACCOUNT_ID,
    // Without a valid hostname there is nothing to look up.
    apiToken: hosts.some((host) => validateHost(host).ok) ? await apiToken(dir) ?? await login(dir) : undefined,
  });
  if (rejected.length) throw new Error(rejected.map(({ host, reason }) => `${host}: ${reason}`).join("\n"));
  if (!allowed.length) throw new Error("No verified hosts");

  const out = join(dir, ".edgeload");
  const cfg = ".edgeload/wrangler.jsonc";
  const entry = fileURLToPath(new URL("../src/worker/index.ts", import.meta.url));
  const token = (await readCredentials(dir)).token ?? randomBytes(32).toString("hex");
  const deployed = await fingerprints(input, scenarios);
  const id = createHash("sha256").update(JSON.stringify(deployed)).digest("hex");
  await build(bundleOptions(entry, scenarios, join(out, "worker.js")));
  await writeFile(join(dir, cfg), JSON.stringify(wranglerConfig(config, allowed, id), null, 2) + "\n");

  const scratch = await mkdtemp(join(out, "deploy-"));
  const output = join(scratch, "output.jsonl");
  const secrets = join(scratch, "secrets.json");
  try {
    await writeFile(secrets, JSON.stringify({ ...scenarioSecrets, EDGELOAD_TOKEN: token }), { mode: 0o600 });
    const upload = async (stdout: Stdout) => {
      const child = wranglerProcess(["deploy", "-c", cfg, "--secrets-file", secrets], dir, stdout, { WRANGLER_OUTPUT_FILE_PATH: output });
      const [code] = await once(child, "close");
      return code === 0;
    };
    // The second time, Wrangler shows what went wrong, or asks for what it needs, such as the account.
    const uploaded = quiet ? await upload("ignore") || await upload("stderr") : await upload("inherit");
    if (!uploaded) throw new Error("wrangler deploy failed");
    const url = captureDeployUrl((await readOptional(output)) ?? "", name);
    if (!url) throw new Error("Wrangler did not report a workers.dev URL");
    const save = async (credentials: Credentials) => {
      const pending = join(scratch, "credentials.json");
      await writeFile(pending, JSON.stringify(credentials) + "\n", { mode: 0o600 });
      await rename(pending, join(out, "credentials.json"));
    };
    await save({ url, token });
    console.error("Waiting for the Worker to become ready");
    await waitUntilReady(url, token, id);
    // Saved last, so that a run after a timeout deploys again instead of reaching the previous version.
    await save({ url, token, deployed });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
