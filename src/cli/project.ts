import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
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

export function parseConfig(input: string) {
  const config = JSON.parse(input);
  if (!config || typeof config.name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(config.name) ||
      typeof config.verifyToken !== "string" || !config.verifyToken.trim() ||
      !Array.isArray(config.hosts) || !config.hosts.length ||
      !config.hosts.every((host: unknown) => typeof host === "string" && /^[a-z0-9.-]+$/i.test(host))) {
    throw new Error(`Expected a Worker name, a nonempty list of hostnames, and a verifyToken in ${CONFIG}`);
  }
  return config as { name: string; hosts: string[]; verifyToken: string };
}

export async function readCredentials(dir: string) {
  const input = await readOptional(join(dir, ".edgeload", "credentials.json"));
  return JSON.parse(input ?? "{}") as { url?: string; token?: string };
}

export async function init(dir = ".") {
  await mkdir(dir, { recursive: true });
  const configPath = join(dir, CONFIG);
  const scenarioPath = join(dir, "scenario.js");
  for (const path of [configPath, scenarioPath]) {
    if (await readOptional(path) !== undefined) throw new Error(`${basename(path)} already exists`);
  }
  const config = { name: "edgeload", hosts: ["api.example.com"], verifyToken: randomBytes(16).toString("hex") };
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n", { flag: "wx" });
  await writeFile(scenarioPath, `export const options = { rate: 1, duration: "30s" };

export default async (http) => {
  await http.get("https://api.example.com/");
};
`, { flag: "wx" });
  const ignorePath = join(dir, ".gitignore");
  const ignore = (await readOptional(ignorePath)) ?? "";
  if (!ignore.split(/\r?\n/).includes(".edgeload/")) {
    await appendFile(ignorePath, (ignore && !ignore.endsWith("\n") ? "\n" : "") + ".edgeload/\n");
  }
}
