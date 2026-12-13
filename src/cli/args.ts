import { parseArgs } from "node:util";
import type { Options, Region } from "../protocol";

export const help = `Usage:
  eload init [dir]
  eload deploy [scenario.js]
  eload run [scenario.js] [--rate n] [--duration 2m] [--region weur --region apac] [--json]`;

const regions: readonly Region[] = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];

type Command = { command: "help" } | {
  command: "init" | "deploy" | "run"; path?: string; overrides: Partial<Options>; json: boolean;
};

export function parseCommand(args: string[]): Command {
  const { values, positionals: [command, path, ...extra] } = parseArgs({
    args, allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      rate: { type: "string" },
      duration: { type: "string" },
      region: { type: "string", multiple: true },
      json: { type: "boolean" },
    },
  });
  if (values.help) return { command: "help" };
  if (extra.length || (command !== "init" && command !== "deploy" && command !== "run")) throw new Error(help);
  if (command !== "run" && Object.keys(values).length) throw new Error("Run flags are only available with eload run");
  const overrides: Partial<Options> = {};
  if (values.rate !== undefined) {
    const rate = Number(values.rate);
    if (!/^\d+(?:\.\d+)?$/.test(values.rate) || !Number.isFinite(rate) || rate <= 0) {
      throw new Error("--rate must be a positive number");
    }
    overrides.rate = rate;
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
