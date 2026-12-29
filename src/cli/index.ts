#!/usr/bin/env node
import { resolve } from "node:path";
import { version } from "../../package.json";
import { afterInit, checkRegions, help, parseCommand, type RunFlags } from "./args";
import { deploy, isDeployed, undeploy } from "./deploy";
import { init, openProject, readSecrets, urlProject, type Project } from "./project";
import { awsCredentials, aws } from "./aws";
import { cloud } from "./cloud";
import { isExample } from "./guard";
import { awsRegions, deployLambda, lambda, undeployLambda, vpcRegions } from "./lambda";
import { local } from "./local";
import { lastBatches, ofBatch, withLabels } from "./record";
import { format, list, readRuns } from "./report";
import { COMMAND } from "./root";
import { runAll } from "./run";
import { color } from "./screen";
import { text } from "./text";
import { isAws, milliseconds, validate } from "../worker/options";
import type { Region } from "../protocol";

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
    return start({ ...await urlProject(options.url), setup: () => ({ headers }) }, options, [{
      scenario: "url", title: options.url,
      ...(options.overrides.rate === undefined && options.overrides.duration === undefined && options.overrides.concurrency === undefined && { hint: " (change with -q and -z)" }),
    }]);
  }
  if (options.command === "report") {
    const { dir, name, settings } = options.url ? await urlProject(options.url) : await openProject(options.config);
    const runs = await readRuns(dir, name);
    if (!runs.length) throw new Error(`${name} has no runs yet`);
    const target = options.url ? new URL(options.url) : undefined;
    // A URL with a path shows that URL only; without one, every URL of the host.
    const about = withLabels(target && target.pathname !== "/" ? runs.filter(({ scenario }) => scenario === target.href) : runs, options.labels ?? {});
    const named = options.scenarios ? about.filter(({ scenario }) => options.scenarios?.includes(scenario)) : about;
    const chosen = options.id ? ofBatch(named, options.id) : named;
    if (!chosen.length) throw new Error(`No run matches. See the runs with ${COMMAND} report --list`);
    const shown = options.last ? lastBatches(chosen, options.last) : chosen;
    if (options.list) return console.log(list(shown));
    const others = new Set(chosen.map(({ batch }) => batch)).size - new Set(shown.map(({ batch }) => batch)).size;
    if (others) console.error(`Earlier commands not shown: ${others}. --list lists them, and --all prints every run`);
    const lines = options.format ? format(options.format, shown, runs) : text(shown, runs).split("\n").map((line) => color(line, process.stdout)).join("\n");
    return console.log(lines);
  }
  const project = await openProject(options.config);
  if (options.command === "deploy") {
    const regions = regionsOf(project, project.scenarios, inVpc(project, options.on));
    checkRegions(options.on, regions);
    if (options.on === "lambda") await deployLambda(aws(awsCredentials()), project, awsRegions(regions), options.yes, true);
    else await deploy(project, options.yes);
    return console.log(`Ready. Start the test with: ${COMMAND} run --on ${options.on}`);
  }
  if (options.command === "delete") {
    const deleted = options.on === "lambda" ? await undeployLambda(aws(awsCredentials()), project, awsRegions(regionsOf(project, project.scenarios, inVpc(project, "lambda"))))
      : await undeploy(project);
    return console.log(`Deleted ${deleted} from your account`);
  }
  const unknown = options.names.find((name) => !project.scenarios.includes(name));
  if (unknown !== undefined) throw new Error(`Unknown scenario ${unknown}. The config has: ${project.scenarios.join(", ")}`);
  const names = options.names.length ? options.names : project.scenarios;
  return start(project, options, names.map((name) => ({ scenario: name, title: name })));
}

/** The regions that the scenarios send from. With `fallback`, a scenario that names none sends from those. */
const regionsOf = ({ config }: Project, names: string[], fallback?: Region[]) =>
  [...new Set(names.flatMap((name) => { const scenario = config.scenarios[name]; return scenario ? scenario.regions ?? fallback ?? validate(scenario).regions : []; }))];

/** With a VPC in the config, Lambda sends from its regions. */
const inVpc = (project: Project, on?: string) => on === "lambda" ? vpcRegions(project)?.filter(isAws) : undefined;

async function start(project: Project, { overrides, note, labels, format, failFast, pause, on, yes }: RunFlags, runs: { scenario: string; title: string; hint?: string }[]) {
  const { dir, config, settings } = project;
  const example = settings.hosts.find(isExample);
  if (example) throw new Error(`${example} is only an example in the documentation. Use the URL of your website or API, or https://edgeload-target.udus.workers.dev/ to try edgeload`);
  const wait = pause ?? settings.pause;
  const output = { format, failFast, ...(wait !== undefined && { pauseMs: milliseconds(wait) }) };
  const vpc = inVpc(project, on);
  // A scenario without regions would send from the default ones, where the VPC is not.
  const planned = runs.map((run) => ({
    ...run, note, labels: { ...config.scenarios[run.scenario]?.labels, ...labels },
    overrides: vpc && !overrides.regions && !config.scenarios[run.scenario]?.regions ? { ...overrides, regions: vpc } : overrides,
  }));
  if (!on) return runAll(local({ config, hosts: settings.hosts, secrets: readSecrets(settings) }), project, planned, output);
  const regions = overrides.regions ?? regionsOf(project, runs.map(({ scenario }) => scenario), vpc);
  checkRegions(on, regions);
  if (on === "lambda") {
    const api = aws(awsCredentials());
    await deployLambda(api, project, awsRegions(regions), yes);
    return runAll(lambda(api, project), project, planned, output);
  }
  if (!await isDeployed(project)) await deploy(project, yes);
  return runAll(cloud(dir, config), project, planned, output);
}

// The command that reads the output may end first, such as head.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
});

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code ?? 0;
}).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
});
