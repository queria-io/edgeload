import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build, type BuildOptions } from "esbuild";
import { version } from "../../package.json";
import { BINDINGS, SCENARIO_MODULE } from "../protocol";
import { validateHost, verifyTargets } from "./guard";
import { ensureVerificationToken, parseConfig, readCredentials, readOptional } from "./project";

/** Fixed, so that a release behaves the same whenever it is deployed. */
const COMPATIBILITY_DATE = "2026-12-01";

export function wranglerConfig(name: string, allowed: string[]) {
  const bindings = Object.values(BINDINGS);
  return {
    name, main: "worker.js", compatibility_date: COMPATIBILITY_DATE,
    durable_objects: { bindings: bindings.map(({ binding, className }) => ({ name: binding, class_name: className })) },
    migrations: [{ tag: "v1", new_sqlite_classes: bindings.map(({ className }) => className) }],
    vars: { ALLOWED_HOSTS: allowed.join(",") },
    observability: { enabled: true },
  };
}

export function bundleOptions(entry: string, scenario: string, outfile: string): BuildOptions {
  return {
    entryPoints: [entry], outfile, bundle: true, format: "esm", target: "es2022",
    conditions: ["workerd", "worker", "browser"], alias: { [SCENARIO_MODULE]: scenario },
    external: ["cloudflare:workers"],
  };
}

export function captureDeployUrl(output: string, name: string) {
  const urls = output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev(?![\w.:-])/gi) ?? [];
  return urls.find((url) => new URL(url).hostname.startsWith(`${name}.`));
}

function wranglerProcess(args: string[], cwd: string, stdout: "inherit" | "pipe", env?: NodeJS.ProcessEnv) {
  const pkg = createRequire(import.meta.url).resolve("wrangler/package.json");
  return spawn(process.execPath, [join(dirname(pkg), "bin/wrangler.js"), ...args], {
    cwd, env: { ...process.env, ...env },
    stdio: stdout === "pipe" ? ["ignore", "pipe", "ignore"] : "inherit",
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

export function parseAuthToken(output: string): string | undefined {
  try {
    const { token } = JSON.parse(output.slice(output.indexOf("{")));
    return typeof token === "string" ? token : undefined;
  } catch { return; }
}

/** Changes when the scenario, the project config or the edgeload version does. */
export async function fingerprint(config: string, scenario: string) {
  const { outputFiles } = await build({
    entryPoints: [scenario], write: false, bundle: true, format: "esm", target: "es2022",
    conditions: ["workerd", "worker", "browser"], external: ["cloudflare:workers"],
    // Leaves out the comments with file paths, which differ between checkouts.
    minify: true, legalComments: "none",
  });
  const hash = createHash("sha256").update(JSON.stringify([version, parseConfig(config)]));
  for (const file of outputFiles) hash.update(file.contents);
  return hash.digest("hex");
}

export async function checkDeployed(dir: string, config: string, scenario: string) {
  const { deployed } = await readCredentials(dir);
  if (!deployed) throw new Error("Nothing is deployed yet. Run edgeload deploy first");
  if (deployed !== await fingerprint(config, scenario)) {
    throw new Error("The scenario, edgeload.json or the edgeload version changed since the last deploy. Run edgeload deploy first");
  }
}

/** A new workers.dev address or secret takes a few seconds to reach every location. */
export async function waitUntilReady(url: string, token: string, { attempts = 30, intervalMs = 2000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (i) await delay(intervalMs);
    try {
      const response = await fetch(new URL("/health", url), {
        redirect: "error", signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${token}` },
      });
      await response.body?.cancel();
      if (response.status === 204) return;
    } catch { /* The address does not resolve yet. */ }
  }
  throw new Error(`${url} did not become ready. Run edgeload deploy again`);
}

export async function deploy(dir: string, input: string, scenario: string) {
  const { name, hosts } = parseConfig(input);
  const verifyToken = await ensureVerificationToken(dir);
  const { allowed, rejected } = await verifyTargets(hosts, {
    verifyToken, accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    // Without a valid hostname there is nothing to look up.
    apiToken: hosts.some((host) => validateHost(host).ok) ? await apiToken(dir) : undefined,
  });
  if (rejected.length) throw new Error(rejected.map(({ host, reason }) => `${host}: ${reason}`).join("\n"));
  if (!allowed.length) throw new Error("No verified hosts");

  const out = join(dir, ".edgeload");
  const cfg = ".edgeload/wrangler.jsonc";
  const entry = fileURLToPath(new URL("../src/worker/index.ts", import.meta.url));
  const token = (await readCredentials(dir)).token ?? randomBytes(32).toString("hex");
  const deployed = await fingerprint(input, scenario);
  await build(bundleOptions(entry, scenario, join(out, "worker.js")));
  await writeFile(join(dir, cfg), JSON.stringify(wranglerConfig(name, allowed), null, 2) + "\n");

  const scratch = await mkdtemp(join(out, "deploy-"));
  const output = join(scratch, "output.jsonl");
  const secrets = join(scratch, "secrets.json");
  try {
    await writeFile(secrets, JSON.stringify({ EDGELOAD_TOKEN: token }), { mode: 0o600 });
    const child = wranglerProcess(["deploy", "-c", cfg, "--secrets-file", secrets], dir, "inherit", { WRANGLER_OUTPUT_FILE_PATH: output });
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error("wrangler deploy failed");
    const url = captureDeployUrl((await readOptional(output)) ?? "", name);
    if (!url) throw new Error("Wrangler did not report a workers.dev URL");
    const pending = join(scratch, "credentials.json");
    await writeFile(pending, JSON.stringify({ url, token, deployed }) + "\n", { mode: 0o600 });
    await rename(pending, join(out, "credentials.json"));
    console.log("Waiting for the Worker to become ready");
    await waitUntilReady(url, token);
    console.log("Ready. Start the test with: npx edgeload run");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
