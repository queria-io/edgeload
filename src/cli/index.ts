#!/usr/bin/env node
import { resolve } from "node:path";
import { version } from "../../package.json";
import { afterInit, help, parseCommand, type RunFlags } from "./args";
import { deploy, isDeployed, undeploy } from "./deploy";
import { init, openProject, readSecrets, urlProject, type Project } from "./project";
import { cloud } from "./cloud";
import { isExample } from "./guard";
import { local } from "./local";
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
    return start({ ...await urlProject(options.url), setup: () => ({ headers }) }, options, [{ scenario: "url", title: options.url }]);
  }
  const project = await openProject(options.config);
  if (options.command === "deploy") {
    await deploy(project, options.yes);
    return console.log("Ready. Start the test with: npx edgeload run --cloud");
  }
  if (options.command === "delete") {
    await undeploy(project);
    return console.log(`Deleted the Worker ${project.settings.name}. The files in results/ are still there`);
  }
  const unknown = options.names.find((name) => !project.scenarios.includes(name));
  if (unknown !== undefined) throw new Error(`Unknown scenario ${unknown}. The config has: ${project.scenarios.join(", ")}`);
  const names = options.names.length ? options.names : project.scenarios;
  return start(project, options, names.map((name) => ({ scenario: name, title: name })));
}

async function start(project: Project, { overrides, note, json, cloud: fromCloud, yes }: RunFlags, runs: { scenario: string; title: string }[]) {
  const { dir, config, settings } = project;
  const example = settings.hosts.find(isExample);
  if (example) throw new Error(`${example} is only an example in the documentation. Use the URL of your website or API, or https://edgeload.udus.dev/ to try edgeload`);
  const planned = runs.map((run) => ({ ...run, overrides, note }));
  if (!fromCloud) return runAll(local({ config, hosts: settings.hosts, secrets: readSecrets(settings) }), project, planned, json);
  if (!await isDeployed(project)) await deploy(project, yes);
  return runAll(cloud(dir), project, planned, json);
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
