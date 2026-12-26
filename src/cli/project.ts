import { randomBytes } from "node:crypto";
import { appendFile, link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

const CONFIG = "edgeload.json";

export async function readOptional(path: string) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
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

export function parseConfig(input: string): { name: string; hosts: string[] } {
  const { name, hosts } = JSON.parse(input) ?? {};
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name) ||
      !Array.isArray(hosts) || !hosts.length ||
      !hosts.every((host: unknown) => typeof host === "string" && /^[a-z0-9.-]+$/i.test(host))) {
    throw new Error(`Expected a Worker name and a nonempty list of hostnames in ${CONFIG}`);
  }
  return { name, hosts };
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
  /** Identifies what the last deploy uploaded; see `fingerprint` in deploy.ts. */
  deployed?: string;
}

export async function readCredentials(dir: string) {
  const input = await readOptional(join(dir, ".edgeload", "credentials.json"));
  return JSON.parse(input ?? "{}") as Credentials;
}

export async function init(dir: string) {
  await mkdir(dir, { recursive: true });
  const configPath = join(dir, CONFIG);
  const scenarioPath = join(dir, "scenario.js");
  for (const path of [configPath, scenarioPath]) {
    if (await readOptional(path) !== undefined) throw new Error(`${basename(path)} already exists`);
  }
  await ensureVerificationToken(dir);
  const config = { name: "edgeload", hosts: ["api.example.com"] };
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", { flag: "wx" });
  await writeFile(scenarioPath, `export const options = { rate: 1, duration: "30s" };

export default async (http) => {
  await http.get("https://api.example.com/");
};
`, { flag: "wx" });
}
