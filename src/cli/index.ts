#!/usr/bin/env node
import { resolve } from "node:path";
import { version } from "../../package.json";
import { afterInit, help, parseCommand, runCommand, type RunFlags } from "./args";
import { deploy, isDeployed } from "./deploy";
import { init, openProject, urlProject, type Scenarios } from "./project";
import { runAll } from "./run";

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
    return deployAndRun(await urlProject(options.url), options, [{ scenario: "scenario.js", title: options.url }]);
  }
  const { names, ...project } = await openProject(options.paths);
  if (options.command === "deploy") {
    await deploy(project.dir, project.config, project.scenarios);
    return console.log(`Ready. Start the test with: ${runCommand(options.paths)}`);
  }
  return deployAndRun(project, options, names.map((name) => ({ scenario: name, title: name })));
}

interface Project { dir: string; config: string; scenarios: Scenarios }

async function deployAndRun({ dir, config, scenarios }: Project, { overrides, note, json }: RunFlags, runs: { scenario: string; title: string }[]) {
  if (!await isDeployed(dir, config, scenarios)) {
    console.error("Deploying to your Cloudflare account");
    await deploy(dir, config, scenarios, { quiet: true });
  }
  return runAll(dir, runs.map((run) => ({ ...run, overrides, note })), json);
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
