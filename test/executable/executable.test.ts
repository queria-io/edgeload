import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { version } from "../../package.json";

const executable = resolve("build/edgeload");
let server: Server;
let dir = "";
let origin = "";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "edgeload-executable-"));
  server = createServer((_, response) => response.end('{"items":[1]}'));
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  server.close();
  await rm(dir, { recursive: true, force: true });
});

/** Runs with no other command in reach, so neither Node.js nor npx. */
async function edgeload(args: string[], env = {}) {
  const child = spawn(executable, args, { cwd: dir, env: { HOME: dir, PATH: dir, ...env } });
  const text = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { text.stdout += chunk; });
  child.stderr.on("data", (chunk) => { text.stderr += chunk; });
  const [code] = await once(child, "close");
  return { code, ...text };
}

/** All iterations of a run. A computer that pauses for a moment skips some, which edgeload counts. */
const iterations = ({ requests, droppedIterations }: { requests: number; droppedIterations: number }) => requests + droppedIterations;

it("prints its version", async () => {
  expect(await edgeload(["--version"])).toEqual({ code: 0, stdout: `${version}\n`, stderr: "" });
});

it("tests a URL, also when two start for the first time", async () => {
  const runs = await Promise.all(["a", "b"].map((path) => edgeload([`${origin}/${path}`, "-q", "20", "-z", "1s", "--json"])));
  for (const { stdout, ...rest } of runs) {
    expect(rest).toMatchObject({ code: 0 });
    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ result: "ok" });
    expect(iterations(result)).toBe(20);
  }
});

it("runs a config in TypeScript", async () => {
  await writeFile(join(dir, "edgeload.config.ts"), `import { defineConfig, wait } from "edgeload";
const path: string = await Promise.resolve("/items");
export default defineConfig({
  name: "api", hosts: ["127.0.0.1"], setup: () => ({ token: "t" }),
  scenarios: { items: { rate: 10, duration: "1s", run: async (http, { token }) => {
    await http.get("${origin}" + path, { headers: { token }, check: async (res) => (await res.json()).items.length === 1 });
    await wait(10);
  } } },
});`);
  const { code, stdout } = await edgeload(["run", "--json"]);
  expect(code).toBe(0);
  const result = JSON.parse(stdout);
  expect(result).toMatchObject({ scenario: "items", result: "ok", endpoints: [{ name: "GET /items" }] });
  expect(iterations(result)).toBe(10);
  expect(await readFile(join(dir, "results/api/runs.jsonl"), "utf8")).toContain("items");
});

it("bundles the Worker and the function", async () => {
  expect((await edgeload(["init", ".", "https://edgeload-target.udus.workers.dev/"])).stdout).toMatch(/ edgeload run\n$/);
  // The requests after the bundling fail, as these are no real logins.
  const cloudflare = await edgeload(["deploy", "--on", "cloudflare", "--yes"], { CLOUDFLARE_API_TOKEN: "invalid" });
  expect(cloudflare).toMatchObject({ code: 2, stderr: expect.stringMatching(/^(Cloudflare: |fetch failed)/) });
  const lambda = await edgeload(["deploy", "--on", "lambda"], { AWS_ACCESS_KEY_ID: "invalid", AWS_SECRET_ACCESS_KEY: "invalid" });
  expect(lambda).toMatchObject({ code: 2, stderr: expect.stringMatching(/^(AWS: |Could not reach sts)/) });
});

it("says how to log in without Node.js", async () => {
  await edgeload(["init", ".", "https://edgeload-target.udus.workers.dev/"]);
  expect((await edgeload(["deploy", "--on", "cloudflare", "--yes"])).stderr).toContain("Set CLOUDFLARE_API_TOKEN");
});
