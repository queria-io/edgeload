// Builds build/edgeload, which runs without Node.js, for the computer that runs this. Needs Node.js 26.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { build } from "esbuild";

const { files } = JSON.parse(readFileSync("package.json", "utf8"));
const run = (command, ...args) => execFileSync(command, args, { stdio: "inherit" });
const mac = process.platform === "darwin";
const out = "build/files";
mkdirSync(out, { recursive: true });

// esbuild itself is CommonJS.
await build({
  entryPoints: ["src/executable.ts"], bundle: true, platform: "node", format: "esm", target: "node26", outfile: `${out}/main.mjs`,
  banner: { js: 'Object.assign(globalThis, { require: process.getBuiltinModule("module").createRequire(import.meta.url), __filename: import.meta.filename, __dirname: import.meta.dirname });' },
});

const require = createRequire(import.meta.url);
const esbuild = createRequire(require.resolve("esbuild")).resolve(`@esbuild/${process.platform}-${process.arch}/bin/esbuild`);
const sources = ["package.json", ...globSync(files.filter((path) => path.startsWith("src/"))).sort()];
const assets = { ...Object.fromEntries(sources.map((path) => [path, path])), esbuild };
const hash = createHash("sha256");
for (const path of Object.values(assets)) hash.update(readFileSync(path));
writeFileSync(`${out}/id`, hash.digest("hex").slice(0, 16));

// The symbols are a fifth of Node.js.
copyFileSync(process.execPath, `${out}/node`);
run("strip", ...(mac ? ["-x"] : []), `${out}/node`);
writeFileSync(`${out}/sea.json`, JSON.stringify({
  main: `${out}/main.mjs`, mainFormat: "module", executable: `${out}/node`, output: "build/edgeload",
  disableExperimentalSEAWarning: true, execArgv: ["--disable-warning=ExperimentalWarning"],
  assets: { ...assets, id: `${out}/id` },
}));
run(process.execPath, "--build-sea", `${out}/sea.json`);
chmodSync("build/edgeload", 0o755);
// The executable contains Node.js and esbuild, whose licenses go with it.
const licenses = ["LICENSE", join(dirname(process.execPath), "../LICENSE"), join(dirname(require.resolve("esbuild/package.json")), "LICENSE.md")];
writeFileSync("build/LICENSE", licenses.map((path) => readFileSync(path, "utf8")).join(`\n${"=".repeat(80)}\n\n`));
if (mac) run("codesign", "--force", "--sign", "-", "build/edgeload");
