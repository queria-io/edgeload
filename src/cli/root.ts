import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import sea from "node:sea";
import vm from "node:vm";

/** Writes the files in the executable to a directory, once for each version. */
function unpack() {
  const parent = join(homedir(), ".edgeload", "app");
  const id = sea.getAsset("id", "utf8");
  const root = join(parent, id);
  if (existsSync(root)) return root;
  mkdirSync(parent, { recursive: true });
  const previous = readdirSync(parent).filter((name) => name !== id && !name.startsWith("unpack-"));
  const pending = mkdtempSync(join(parent, "unpack-"));
  for (const key of sea.getAssetKeys()) {
    const path = join(pending, key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, new Uint8Array(sea.getRawAsset(key) as ArrayBuffer), { mode: 0o755 });
  }
  try {
    renameSync(pending, root);
  } catch (error) {
    rmSync(pending, { recursive: true, force: true });
    // Another process may have been first.
    if (!existsSync(root)) throw error;
  }
  for (const name of previous) rmSync(join(parent, name), { recursive: true, force: true });
  return root;
}

/** Where the sources of the Worker and the function are. */
export const ROOT = sea.isSea() ? unpack() : dirname(createRequire(import.meta.url).resolve("edgeload/package.json"));

/** What to type to run this. */
export const COMMAND = sea.isSea() ? "edgeload" : "npx edgeload";

/** `import()` in the executable only finds the modules of Node.js, so this uses the one outside. */
export const importModule: (url: string) => Promise<any> = sea.isSea()
  ? vm.runInThisContext("(url) => import(url)", { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER })
  : (url) => import(url);
