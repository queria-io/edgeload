import { parseArgs } from "node:util";
import type { Options, Region } from "../protocol";

export const help = `Usage:
  edgeload https://api.example.com/path [options]

With a scenario file:
  edgeload init [dir] [https://api.example.com/path]
  edgeload deploy [scenario.js]
  edgeload run [scenario.js] [options]

Options:
  -q, --rate n         Iterations started per second (default for a URL: 10)
  -z, --duration 2m    Length of the test (default for a URL: 10s)
  --region apac        Where to send from; repeat for several (default: wnam, weur, apac)
                       One of wnam, enam, sam, weur, eeur, apac, oc, afr, me
  --rate-per-runner n  Lower this when iterations are skipped
  --json               Print the result as JSON
  --version, --help

eload is a shorter name for the same command.`;

/** The commands to type next, with the path the user gave: `run` checks and starts the scenario it is given. */
export const afterInit = (dir?: string, url?: string) => [
  ...(dir ? [`cd ${dir}`] : []),
  url ? "Edit the requests and the rate in scenario.js" : "Set your hostnames in edgeload.json and write your requests in scenario.js",
  "npx edgeload run",
].map((step, i) => `  ${i + 1}. ${step}`).join("\n");

export const runCommand = (scenario?: string) => `npx edgeload run${scenario ? ` ${scenario}` : ""}`;

const regions: readonly Region[] = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];

type Command = { command: "help" } | { command: "version" } | {
  command: "init"; path?: string; url?: string;
} | {
  command: "deploy"; path?: string;
} | {
  command: "run"; path?: string; overrides: Partial<Options>; json: boolean;
} | {
  command: "url"; url: string; overrides: Partial<Options>; json: boolean;
};

const isUrl = (value: string) => /^https?:\/\//i.test(value);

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
      rate: { type: "string", short: "q" },
      "rate-per-runner": { type: "string" },
      duration: { type: "string", short: "z" },
      region: { type: "string", multiple: true },
      json: { type: "boolean" },
    },
  });
  if (values.help) return { command: "help" };
  if (values.version) return { command: "version" };
  if (command === "init" && !Object.keys(values).length) {
    const given = [path, ...extra].filter((value) => value !== undefined);
    const [url, ...otherUrls] = given.filter(isUrl);
    const [dir, ...otherDirs] = given.filter((value) => !isUrl(value));
    if (otherUrls.length || otherDirs.length) throw new Error(help);
    return { command, path: dir, url };
  }
  const url = command !== undefined && isUrl(command) ? command : undefined;
  if (extra.length || (url ? path !== undefined : command !== "init" && command !== "deploy" && command !== "run")) throw new Error(help);
  if (command === "init" || (command === "deploy" && Object.keys(values).length)) {
    throw new Error("Run flags are only available with a URL or edgeload run");
  }
  if (command === "deploy") return { command, path };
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
  const json = values.json ?? false;
  return url ? { command: "url", url: new URL(url).href, overrides, json } : { command: "run", path, overrides, json };
}
