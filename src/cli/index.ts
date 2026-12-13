#!/usr/bin/env node
import { join, resolve } from "node:path";
import { help, parseCommand } from "./args";
import { deploy } from "./deploy";
import { findProject, init } from "./project";
import { run } from "./run";

async function main(args: string[]) {
  const options = parseCommand(args);
  if (options.command === "help") return console.log(help);
  if (options.command === "init") return init(options.path);
  const { dir, config } = await findProject(options.path);
  if (options.command === "deploy") return deploy(dir, config, options.path ? resolve(options.path) : join(dir, "scenario.js"));
  return run(dir, { overrides: options.overrides }, options.json);
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
