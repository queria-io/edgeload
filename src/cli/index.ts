#!/usr/bin/env node
import { join, resolve } from "node:path";
import { version } from "../../package.json";
import { help, parseCommand } from "./args";
import { checkDeployed, deploy } from "./deploy";
import { findProject, init } from "./project";
import { run } from "./run";

async function main(args: string[]) {
  const options = parseCommand(args);
  if (options.command === "help") return console.log(help);
  if (options.command === "version") return console.log(version);
  if (options.command === "init") {
    const dir = options.path ?? ".";
    await init(dir);
    return console.log(`Created edgeload.json and scenario.js in ${resolve(dir)}
Next:
  1. Set your hostnames in edgeload.json and write your requests in scenario.js
  2. npx edgeload deploy
  3. npx edgeload run`);
  }
  const { dir, config } = await findProject(options.path);
  const scenario = options.path ? resolve(options.path) : join(dir, "scenario.js");
  if (options.command === "deploy") return deploy(dir, config, scenario);
  await checkDeployed(dir, config, scenario);
  return run(dir, { overrides: options.overrides }, options.json);
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
