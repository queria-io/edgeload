import { spawn } from "node:child_process";
import { once } from "node:events";

export type Api = <T>(method: string, path: string, body?: unknown) => Promise<T>;

interface Account { id: string; name: string }
interface Envelope { success: boolean; result: never; errors?: { code: number; message: string }[] }

/** Calls the Cloudflare API. */
export const cloudflare = (token: string): Api => async (method, path, body) => {
  const form = body instanceof FormData;
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    method, redirect: "error", signal: AbortSignal.timeout(60_000),
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && !form && { "Content-Type": "application/json" }) },
    body: form ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const { success, result, errors = [] } = await response.json().catch(() => ({ success: false })) as Envelope;
  if (!response.ok || !success) {
    // The path has the account ID, so the message leaves it out.
    const reason = errors.map(({ code, message }) => `${message} (code ${code})`).join("; ");
    throw new Error(`Cloudflare: ${reason || `HTTP ${response.status}`}`);
  }
  return result;
};

/**
 * Runs Wrangler, only to log in: it downloads more than 100 MB when it is not on this computer yet.
 * The current directory comes first, then what earlier `npx wrangler` commands have downloaded.
 */
async function wrangler(args: string[], output: "pipe" | "show") {
  // Set by `npx --package=edgeload`. The npx below would take it over and not find Wrangler.
  const { npm_config_package: _, ...env } = process.env;
  const child = spawn("npx", ["--yes", "--prefer-offline", "wrangler", ...args], {
    env, shell: process.platform === "win32",
    stdio: output === "pipe" ? ["ignore", "pipe", "ignore"] : ["inherit", 2, "inherit"],
  });
  let text = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
  // Without Node.js, there is no npx.
  const [code] = await once(child, "close").catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return []; });
  return code === 0 ? text : undefined;
}

export function parseAuthToken(output: string): string | undefined {
  try {
    const { token } = JSON.parse(output.slice(output.indexOf("{")));
    return typeof token === "string" ? token : undefined;
  } catch { return; }
}

/** The API token from the environment, or the one from `wrangler login`. Opens the browser if there is someone to log in. */
export async function apiToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  console.error("Reading your Cloudflare login from Wrangler. Without Wrangler on this computer, npx downloads it once");
  const saved = async () => parseAuthToken(await wrangler(["auth", "token", "--json"], "pipe") ?? "");
  const token = await saved();
  if (token || !process.stdin.isTTY || !process.stderr.isTTY) return token;
  console.error("Log in to Cloudflare to send requests from your own account");
  return await wrangler(["login"], "show") === undefined ? undefined : saved();
}

/** The name of the account, or its ID if the token cannot read the name. */
export const accountName = async (api: Api, id: string) =>
  (await api<Account>("GET", `/accounts/${id}`).catch(() => undefined))?.name ?? id;

/** The account to deploy to: the one set, else the only one. */
export async function findAccount(api: Api, configured?: string) {
  const set = configured ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  if (set) return set;
  const accounts = await api<Account[]>("GET", "/accounts?per_page=50");
  const [only] = accounts;
  if (only && accounts.length === 1) return only.id;
  throw new Error([
    "Set accountId in your config or CLOUDFLARE_ACCOUNT_ID to the Cloudflare account to deploy to",
    ...accounts.map(({ id, name }) => `  ${id}  ${name}`),
  ].join("\n"));
}

export interface Upload {
  name: string;
  code: string;
  metadata: Record<string, unknown>;
  /** The Durable Object classes. */
  classes: string[];
}

const MIGRATED = "v4";

/**
 * What Cloudflare has to create or delete with this upload. Workers of earlier versions are at v1 or v3, with the
 * class Coordinator, or at v2, which also has the class History.
 */
export function migration(classes: string[], current?: string) {
  if (!current) return { new_tag: MIGRATED, steps: [{ new_sqlite_classes: classes }] };
  if (current === MIGRATED) return;
  return { old_tag: current, new_tag: MIGRATED, steps: [{ deleted_classes: current === "v2" ? ["History", "Coordinator"] : ["Coordinator"] }] };
}

/** Creates or replaces the Worker and returns its workers.dev address. */
export async function upload(api: Api, accountId: string, { name, code, metadata, classes }: Upload) {
  const workers = `/accounts/${accountId}/workers`;
  const [scripts, { subdomain }] = await Promise.all([
    api<{ id: string; migration_tag?: string }[]>("GET", `${workers}/scripts`),
    api<{ subdomain: string }>("GET", `${workers}/subdomain`).catch((error) => {
      throw new Error(`${error instanceof Error ? error.message : error}\nIf the account has no workers.dev subdomain yet, open Workers in the Cloudflare dashboard once to get one`);
    }),
  ]);
  const form = new FormData();
  form.set("metadata", JSON.stringify({
    ...metadata, main_module: "worker.js",
    migrations: migration(classes, scripts.find(({ id }) => id === name)?.migration_tag),
  }));
  form.set("worker.js", new File([code], "worker.js", { type: "application/javascript+module" }));
  await api("PUT", `${workers}/scripts/${name}`, form);
  await api("POST", `${workers}/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
  return `https://${name}.${subdomain}.workers.dev`;
}

/** Deletes the Worker with its Durable Objects. */
export const remove = (api: Api, accountId: string, name: string) =>
  api("DELETE", `/accounts/${accountId}/workers/scripts/${name}?force=true`);
