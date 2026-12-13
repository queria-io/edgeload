import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type BuildOptions } from "esbuild";
import { BINDINGS, SCENARIO_MODULE } from "../protocol";
import { verifyTargets } from "./guard";
import { ensureVerificationToken, parseConfig, readCredentials, readOptional } from "./project";

export function wranglerConfig(name: string, allowed: string[], date = new Date()) {
  const bindings = Object.values(BINDINGS);
  return {
    name, main: "worker.js", compatibility_date: date.toISOString().slice(0, 10),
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

async function wrangler(args: string[], cwd: string, outputPath: string, input?: string) {
  const pkg = createRequire(import.meta.url).resolve("wrangler/package.json");
  const child = spawn(process.execPath, [join(dirname(pkg), "bin/wrangler.js"), ...args], {
    cwd, env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: outputPath },
    stdio: [input === undefined ? "inherit" : "pipe", "inherit", "inherit"],
  });
  const closed = once(child, "close");
  child.stdin?.on("error", () => child.kill());
  child.stdin?.end(input);
  const [code] = await closed;
  if (code !== 0) throw new Error(`wrangler ${args[0]} failed`);
}

export async function deploy(dir: string, input: string, scenario: string) {
  const { name, hosts } = parseConfig(input);
  const verifyToken = await ensureVerificationToken(dir);
  const { allowed, rejected } = await verifyTargets(hosts, {
    verifyToken, accountId: process.env.CLOUDFLARE_ACCOUNT_ID, apiToken: process.env.CLOUDFLARE_API_TOKEN,
  });
  if (rejected.length) throw new Error(rejected.map(({ host, reason }) => `${host}: ${reason}`).join("\n"));
  if (!allowed.length) throw new Error("No verified hosts");

  const out = join(dir, ".edgeload");
  const cfg = ".edgeload/wrangler.jsonc";
  const entry = fileURLToPath(new URL("../src/worker/index.ts", import.meta.url));
  const credentials = await readCredentials(dir);
  await build(bundleOptions(entry, scenario, join(out, "worker.js")));
  await writeFile(join(dir, cfg), JSON.stringify(wranglerConfig(name, allowed), null, 2) + "\n");

  const scratch = await mkdtemp(join(out, "deploy-"));
  const output = join(scratch, "output.jsonl");
  try {
    await wrangler(["deploy", "-c", cfg], dir, output);
    const url = captureDeployUrl((await readOptional(output)) ?? "", name);
    if (!url) throw new Error("Wrangler did not report a workers.dev URL");
    let token = credentials.token;
    if (!token) {
      token = randomBytes(32).toString("hex");
      await wrangler(["secret", "put", "EDGELOAD_TOKEN", "-c", cfg], dir, output, token + "\n");
    }
    const pending = join(scratch, "credentials.json");
    await writeFile(pending, JSON.stringify({ url, token }) + "\n", { mode: 0o600 });
    await rename(pending, join(out, "credentials.json"));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
