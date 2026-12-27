#!/usr/bin/env node
import { resolve } from "node:path";
import { version } from "../../package.json";
import { afterInit, help, parseCommand, type RunFlags } from "./args";
import { deploy, isDeployed, undeploy } from "./deploy";
import { init, openProject, urlProject, type Project } from "./project";
import { runAll } from "./run";

async function main(args: string[]) {
  const options = parseCommand(args);
  if (options.command === "help") return console.log(help);
  if (options.command === "version") return console.log(version);
  if (options.command === "init") {
    const dir = options.path ?? ".";
    await init(dir, options.url);
    return console.log(`Created edgeload.config.ts in ${resolve(dir)}\nNext:\n${afterInit(options.path, options.url)}`);
  }
  if (options.command === "url") {
    const { headers } = options;
    return deployAndRun({ ...await urlProject(options.url), setup: () => ({ headers }) }, options, [{ scenario: "url", title: options.url }]);
  }
  const project = await openProject(options.config);
  if (options.command === "deploy") {
    await deploy(project);
    return console.log("Ready. Start the test with: npx edgeload run");
  }
  if (options.command === "delete") {
    await undeploy(project);
    return console.log(`Deleted the Worker ${project.settings.name} and its result pages. The files in results/ are still there`);
  }
  const unknown = options.names.find((name) => !project.scenarios.includes(name));
  if (unknown !== undefined) throw new Error(`Unknown scenario ${unknown}. The config has: ${project.scenarios.join(", ")}`);
  const names = options.names.length ? options.names : project.scenarios;
  return deployAndRun(project, options, names.map((name) => ({ scenario: name, title: name })));
}

async function deployAndRun(project: Project, { overrides, note, json }: RunFlags, runs: { scenario: string; title: string }[]) {
  if (!await isDeployed(project)) {
    console.error("Deploying to your Cloudflare account");
    await deploy(project);
  }
  return runAll(project, runs.map((run) => ({ ...run, overrides, note })), json);
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
