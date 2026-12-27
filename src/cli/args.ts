import { parseArgs } from "node:util";
import type { Overrides, Region } from "../protocol";

export const help = `Usage:
  edgeload https://edgeload.udus.dev/ [options]

With scenarios in edgeload.config.ts:
  edgeload init [dir] [https://api.example.com/path]
  edgeload run [name ...] [options]
                       Runs these scenarios, or all of them, one after another
  edgeload deploy      Creates or updates the Worker for --cloud without running a test
  edgeload delete      Deletes the Worker from your account

Options:
  -q, --rate n         Iterations started per second (default for a URL: 10)
  -z, --duration 2m    Length of the test (default for a URL: 10s)
  -H "Name: value"     Header to send, only with a URL; repeat for several
  --note "text"        Shown with the result, to tell runs apart
  --config file        Config to use (default: the nearest edgeload.config.ts)
  --json               Print the result as JSON
  --version, --help

The requests come from this computer. To send them from several regions at once:
  --cloud              Send from Cloudflare, with a Worker in your own account
  --region apac        Where to send from; repeat for several (default: wnam, weur, apac)
                       One of wnam, enam, sam, weur, eeur, apac, oc, afr, me
  --rate-per-runner n  Lower this when iterations are skipped
  -y, --yes            Create the Worker without asking first, for example in CI

eload is a shorter name for the same command.`;

/** The commands to type next. */
export const afterInit = (dir?: string, url?: string) => [
  ...(dir ? [`cd ${dir}`] : []),
  url ? "Edit the rate and the scenarios in edgeload.config.ts" : "Set your URL in edgeload.config.ts",
  "npx edgeload run",
].map((step, i) => `  ${i + 1}. ${step}`).join("\n");

const regions: readonly Region[] = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];

export interface RunFlags { overrides: Overrides; note?: string; json: boolean; cloud: boolean; yes: boolean }

type Command = { command: "help" } | { command: "version" } | {
  command: "init"; path?: string; url?: string;
} | {
  command: "deploy"; config?: string; yes: boolean;
} | {
  command: "delete"; config?: string;
} | ({
  command: "run"; names: string[]; config?: string;
} & RunFlags) | ({
  command: "url"; url: string; headers: Record<string, string>;
} & RunFlags);

const isUrl = (value: string) => /^https?:\/\//i.test(value);

function positive(flag: string, value: string) {
  const number = Number(value);
  if (!/^\d+(?:\.\d+)?$/.test(value) || !Number.isFinite(number) || number <= 0) {
    throw new Error(`${flag} must be a positive number`);
  }
  return number;
}

function parseHeaders(lines: string[]) {
  return Object.fromEntries(lines.map((line) => {
    const [, name, value] = /^([\w!#$%&'*+.^`|~-]+):\s*(.*)$/.exec(line) ?? [];
    // The value may be a token, so the message leaves it out.
    if (name === undefined || value === undefined) throw new Error('Expected -H "Name: value"');
    return [name, value];
  }));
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
      header: { type: "string", short: "H", multiple: true },
      note: { type: "string" },
      json: { type: "boolean" },
      cloud: { type: "boolean" },
      yes: { type: "boolean", short: "y" },
      config: { type: "string" },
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
  const names = [path, ...extra].filter((value) => value !== undefined);
  const bare = command === "deploy" || command === "delete";
  if (url ? names.length || values.config !== undefined : (command !== "init" && !bare && command !== "run") || names.some(isUrl) || (bare && names.length > 0)) throw new Error(help);
  if (!url && values.header) throw new Error("-H is only available with a URL. Set headers in your config");
  if (command === "init" || (bare && Object.keys(values).some((flag) => flag !== "config" && !(command === "deploy" && flag === "yes")))) {
    throw new Error("Run flags are only available with a URL or edgeload run");
  }
  const { cloud = false, yes = false } = values;
  if (command === "deploy") return { command, config: values.config, yes };
  if (command === "delete") return { command, config: values.config };
  const cloudOnly = (["region", "rate-per-runner", "yes"] as const).find((flag) => values[flag] !== undefined);
  if (cloudOnly && !cloud) throw new Error(`--${cloudOnly} is only available with --cloud`);
  const overrides: Overrides = {};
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
  const flags = { overrides, json: values.json ?? false, cloud, yes, ...(values.note !== undefined && { note: values.note }) };
  return url ? { command: "url", url: new URL(url).href, headers: parseHeaders(values.header ?? []), ...flags } : { command: "run", names, config: values.config, ...flags };
}
