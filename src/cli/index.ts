#!/usr/bin/env node
import { basename, join, resolve } from "node:path";
import { version } from "../../package.json";
import { afterInit, help, parseCommand, runCommand, type RunFlags } from "./args";
import { deploy, isDeployed } from "./deploy";
import { findProject, init, urlProject } from "./project";
import { run } from "./run";

async function main(args: string[]) {
  const options = parseCommand(args);
  if (options.command === "help") return console.log(help);
  if (options.command === "version") return console.log(version);
  if (options.command === "init") {
    const dir = options.path ?? ".";
    await init(dir, options.url);
    return console.log(`Created edgeload.json and scenario.js in ${resolve(dir)}\nNext:\n${afterInit(options.path, options.url)}`);
  }
  if (options.command === "url") {
    return deployAndRun(await urlProject(options.url), options, options.url);
  }
  const { dir, config } = await findProject(options.path);
  const scenario = options.path ? resolve(options.path) : join(dir, "scenario.js");
  if (options.command === "deploy") {
    await deploy(dir, config, scenario);
    return console.log(`Ready. Start the test with: ${runCommand(options.path)}`);
  }
  return deployAndRun({ dir, config, scenario }, options, basename(scenario));
}

interface Project { dir: string; config: string; scenario: string }

async function deployAndRun({ dir, config, scenario }: Project, { overrides, note, json }: RunFlags, title: string) {
  if (!await isDeployed(dir, config, scenario)) {
    console.error("Deploying to your Cloudflare account");
    await deploy(dir, config, scenario, { quiet: true });
  }
  return run(dir, { overrides, title, note }, json);
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
