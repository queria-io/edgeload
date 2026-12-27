import { parseArgs } from "node:util";
import type { Overrides, Region } from "../protocol";
import type { Format } from "./report";

export const help = `Usage:
  edgeload https://edgeload.udus.dev/ [options]

With scenarios in edgeload.config.ts:
  edgeload init [dir] [https://api.example.com/path]
  edgeload run [name ...] [options]
                       Runs these scenarios, or all of them, one after another
  edgeload report [https://edgeload.udus.dev/] [--last n] [--csv | --json]
                       Prints the runs so far as Markdown, CSV or JSON Lines
  edgeload deploy      Creates or updates the Worker for --cloud without running a test
  edgeload delete      Deletes the Worker from your account

Options:
  -q, --rate n         Iterations started per second (default for a URL: 10)
  -z, --duration 2m    Length of the test (default for a URL: 10s)
  -H "Name: value"     Header to send, only with a URL; repeat for several
  --note "text"        Shown with the result, to tell runs apart
  --label key=value    Shown with the result, for example version=1.4.2; repeat for several
  --fail-fast          Do not run the other scenarios after one fails
  --config file        Config to use (default: the nearest edgeload.config.ts)
  --md, --csv, --json  Print only the results, as Markdown, CSV or JSON Lines, to pipe them to
                       another command. Everything else goes to standard error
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

export interface RunFlags { overrides: Overrides; note?: string; labels: Record<string, string>; format?: Format; failFast: boolean; cloud: boolean; yes: boolean }

type Command = { command: "help" } | { command: "version" } | {
  command: "init"; path?: string; url?: string;
} | {
  command: "deploy"; config?: string; yes: boolean;
} | {
  command: "delete"; config?: string;
} | {
  command: "report"; url?: string; config?: string; format: Format; last?: number;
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

const parseLabels = (labels: string[]) => Object.fromEntries(labels.map((label) => {
  const [, key, value] = /^([\w.-]+)=(.*)$/s.exec(label) ?? [];
  if (key === undefined || value === undefined) throw new Error("Expected --label key=value");
  return [key, value];
}));

const FORMATS = ["md", "csv", "json"] as const;

function parseReport(values: Record<string, unknown>, given: string[], format?: Format): Command {
  const { config, last } = values;
  const other = Object.keys(values).find((flag) => !["config", "last", ...FORMATS].includes(flag));
  if (other) throw new Error(`--${other} is not available with edgeload report`);
  const [url, ...extra] = given;
  if (extra.length || (url !== undefined && (!isUrl(url) || config !== undefined))) throw new Error(help);
  const count = last === undefined ? undefined : Number(last);
  if (count !== undefined && !(Number.isSafeInteger(count) && count > 0)) throw new Error("--last must be a positive integer");
  return { command: "report", format: format ?? "md", url, config: typeof config === "string" ? config : undefined, last: count };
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
      label: { type: "string", multiple: true },
      "fail-fast": { type: "boolean" },
      last: { type: "string" },
      md: { type: "boolean" },
      csv: { type: "boolean" },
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
  const [format, ...otherFormats] = FORMATS.filter((name) => values[name]);
  if (otherFormats.length) throw new Error("Expected only one of --md, --csv and --json");
  if (command === "report") return parseReport(values, names, format);
  if (values.last !== undefined) throw new Error("--last is only available with edgeload report");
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
  const flags = {
    overrides, labels: parseLabels(values.label ?? []), failFast: values["fail-fast"] ?? false, cloud, yes, ...(format && { format }),
    ...(values.note !== undefined && { note: values.note }),
  };
  return url ? { command: "url", url: new URL(url).href, headers: parseHeaders(values.header ?? []), ...flags } : { command: "run", names, config: values.config, ...flags };
}
