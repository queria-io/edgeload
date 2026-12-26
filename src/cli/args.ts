import { parseArgs } from "node:util";
import type { Options, Region } from "../protocol";

export const help = `Usage:
  edgeload init [dir]
  edgeload deploy [scenario.js]
  edgeload run [scenario.js] [--rate n] [--duration 2m] [--region weur --region apac] [--rate-per-runner n] [--json]
  edgeload --version

eload is a shorter name for the same command.`;

/** The commands to type next, with the path the user gave: `run` checks and starts the scenario it is given. */
export const afterInit = (dir?: string) => [
  ...(dir ? [`cd ${dir}`] : []),
  "Set your hostnames in edgeload.json and write your requests in scenario.js",
  "npx edgeload deploy",
  "npx edgeload run",
].map((step, i) => `  ${i + 1}. ${step}`).join("\n");

export const runCommand = (scenario?: string) => `npx edgeload run${scenario ? ` ${scenario}` : ""}`;

const regions: readonly Region[] = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];

type Command = { command: "help" } | { command: "version" } | {
  command: "init" | "deploy" | "run"; path?: string; overrides: Partial<Options>; json: boolean;
};

function positive(flag: string, value: string) {
  const number = Number(value);
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(number) || number <= 0) {
    throw new Error(`${flag} must be a positive number`);
  }
  return number;
}

export function parseCommand(args: string[]): Command {
  const { values, positionals: [command, path, ...extra] } = parseArgs({
    args, allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      rate: { type: "string" },
      "rate-per-runner": { type: "string" },
      duration: { type: "string" },
      region: { type: "string", multiple: true },
      json: { type: "boolean" },
    },
  });
  if (values.help) return { command: "help" };
  if (values.version) return { command: "version" };
  if (extra.length || (command !== "init" && command !== "deploy" && command !== "run")) throw new Error(help);
  if (command !== "run" && Object.keys(values).length) throw new Error("Run flags are only available with edgeload run");
  const overrides: Partial<Options> = {};
  if (values.rate !== undefined) overrides.rate = positive("--rate", values.rate);
  if (values["rate-per-runner"] !== undefined) {
    overrides.ratePerRunner = positive("--rate-per-runner", values["rate-per-runner"]);
  }
  if (values.duration !== undefined) {
    if (!/^0*[1-9]\d*[smh]$/.test(values.duration) || !Number.isSafeInteger(Number(values.duration.slice(0, -1)))) {
      throw new Error("--duration must be a positive integer followed by s, m, or h");
    }
    overrides.duration = values.duration;
  }
  if (values.region) overrides.regions = values.region.map((value) => {
    const region = regions.find((candidate) => candidate === value);
    if (!region) throw new Error(`Unknown region: ${value}`);
    return region;
  });
  return { command, path, overrides, json: values.json ?? false };
}
