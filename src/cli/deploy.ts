import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { build, type BuildOptions } from "esbuild";
import { version } from "../../package.json";
import { BINDINGS, CONFIG_MODULE } from "../protocol";
import { accountName, apiToken, cloudflare, findAccount, remove, upload } from "./cloudflare";
import { publicHosts } from "./guard";
import { BUNDLE, ensureStateDir, readCredentials, readSecrets, type Credentials, type Project } from "./project";
import { ROOT } from "./root";

/** Fixed, so that a release behaves the same whenever it is deployed. */
const COMPATIBILITY_DATE = "2026-12-01";

const bindings = Object.values(BINDINGS);

export const workerMetadata = (vars: Record<string, string>, secrets: Record<string, string>) => ({
  compatibility_date: COMPATIBILITY_DATE,
  bindings: [
    ...bindings.map(({ binding, className }) => ({ type: "durable_object_namespace", name: binding, class_name: className })),
    ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
    ...Object.entries(secrets).map(([name, text]) => ({ type: "secret_text", name, text })),
  ],
  observability: { enabled: true },
});

export const bundleOptions = (entry: string, config: string) => ({
  ...BUNDLE, entryPoints: [entry], write: false, alias: { ...BUNDLE.alias, [CONFIG_MODULE]: config }, external: ["cloudflare:workers"],
}) satisfies BuildOptions;

/** Changes when the config, a secret or the edgeload version does. */
export const fingerprint = ({ settings, code }: Project) =>
  createHash("sha256").update(JSON.stringify([version, settings, readSecrets(settings), code])).digest("hex");

export const isDeployed = async (project: Project) => (await readCredentials(project.dir)).deployed === fingerprint(project);

/** A new workers.dev address or version takes a few seconds to arrive. Until then, the previous deploy may answer. */
export async function waitUntilReady(url: string, token: string, deployed: string, { attempts = 120, intervalMs = 500 } = {}) {
  for (let i = 0; i < attempts; i++) {
    if (i) await delay(intervalMs);
    try {
      const response = await fetch(new URL("/health", url), {
        redirect: "error", signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok && await response.text() === deployed) return;
    } catch { /* The address does not resolve yet. */ }
  }
  throw new Error(`${url} did not become ready. Run edgeload deploy --on cloudflare again`);
}

async function save(dir: string, credentials: Credentials) {
  const out = await ensureStateDir(dir);
  const scratch = await mkdtemp(join(out, "save-"));
  try {
    const pending = join(scratch, "credentials.json");
    await writeFile(pending, JSON.stringify(credentials) + "\n", { mode: 0o600 });
    await rename(pending, join(out, "credentials.json"));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const LOGIN = "Set CLOUDFLARE_API_TOKEN, or log in with: npx wrangler login (needs Node.js)";

/** Nothing is created in the account before the user has seen what and where. */
export async function confirm(lines: string[], yes: boolean) {
  console.error(lines.join("\n"));
  if (yes) return;
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Nothing was created. Add --yes to create it without being asked");
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await prompt.question("Continue? (y/N) ").finally(() => prompt.close());
  if (!/^y(es)?$/i.test(answer.trim())) throw new Error("Nothing was created");
}

export async function deploy(project: Project, yes: boolean) {
  const { dir, file, settings } = project;
  const { name, accountId, secrets } = settings;
  const scenarioSecrets = readSecrets(settings);
  const hosts = publicHosts(settings.hosts);
  await ensureStateDir(dir);
  const login = await apiToken();
  if (!login) throw new Error(LOGIN);

  const deployed = fingerprint(project);
  const { token = randomBytes(32).toString("hex"), url: existing } = await readCredentials(dir);
  const { outputFiles } = await build(bundleOptions(join(ROOT, "src/worker/index.ts"), file));
  const api = cloudflare(login);
  const account = await findAccount(api, accountId);
  const saved = await readCredentials(dir);
  const before = deployedName(existing);
  // One folder deploys one Worker, so that edgeload delete finds everything it has created.
  if (before !== undefined) {
    const elsewhere = saved.accountId !== undefined && saved.accountId !== account;
    if (elsewhere || before !== name) {
      throw new Error(`This folder has deployed ${before}${elsewhere ? " to another Cloudflare account" : `, and the config now names ${name}`}. ` +
        `Delete it first with edgeload delete --on cloudflare${elsewhere ? ", with the login of that account" : ""}`);
    }
  }
  if (before === undefined) {
    await confirm([
      "This creates a Worker in your Cloudflare account:",
      `  Account:  ${await accountName(api, account)}`,
      `  Worker:   ${name}`,
      `  Sends to: ${hosts.join(", ")}`,
      "It publishes no results. It stays in the account until you run edgeload delete --on cloudflare.",
    ], yes);
  }
  console.error("Deploying to Cloudflare");
  const url = await upload(api, account, {
    name, classes: bindings.map(({ className }) => className), code: outputFiles.map(({ text }) => text).join(""),
    metadata: workerMetadata(
      { ALLOWED_HOSTS: hosts.join(","), SCENARIO_SECRETS: secrets.join(","), DEPLOYED: deployed },
      { ...scenarioSecrets, EDGELOAD_TOKEN: token },
    ),
  });
  await save(dir, { url, token, accountId: account });
  console.error("Waiting for the Worker to become ready");
  await waitUntilReady(url, token, deployed);
  // Saved last, so that a run after a timeout deploys again instead of reaching the previous version.
  await save(dir, { url, token, accountId: account, deployed });
}

/** The name of the Worker at an address such as https://edgeload-shop.example.workers.dev. */
const deployedName = (url?: string) => url === undefined ? undefined : new URL(url).hostname.split(".")[0];

/** Deletes the Worker that this folder has deployed. Returns its name. */
export async function undeploy({ dir, settings, settings: { accountId } }: Project) {
  const { deployed: _, url, ...credentials } = await readCredentials(dir);
  const name = deployedName(url) ?? settings.name;
  const login = await apiToken();
  if (!login) throw new Error(LOGIN);
  const api = cloudflare(login);
  await remove(api, credentials.accountId ?? await findAccount(api, accountId), name);
  await save(dir, credentials);
  return name;
}
