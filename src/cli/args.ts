import { parseArgs } from "node:util";
import type { Overrides, Region } from "../protocol";
import { HINTS, isAws, isHint, milliseconds } from "../worker/options";
import type { Format } from "./report";
import { COMMAND } from "./root";
import { nameSend, parseDestination, type Choice } from "./send";

export const help = `Usage:
  edgeload https://edgeload.udus.dev/ [options]

With scenarios in edgeload.config.ts:
  edgeload init [dir] [https://api.example.com/path]
  edgeload run [name ...] [options]
                       Runs these scenarios, or all of them, one after another
  edgeload report [https://edgeload.udus.dev/] [id] [--last n | --all] [--label key=value] [--csv | --json]
                       Prints the runs of the latest command as Markdown, CSV or JSON Lines. With an
                       ID from --list, the runs of that command. With --all, every run
  edgeload report --list
                       Lists the runs with the ID of their command, which is the time it started
  edgeload deploy --on lambda
                       Creates or updates what --on needs, without running a test
  edgeload delete --on lambda
                       Deletes it from your account

Options:
  -q, --rate n         Iterations started per second (default for a URL: 10)
  -c, --concurrency n  Instead of a rate: this many iterations at a time, each starting
                       when the one before has ended
  --ramp-to n          Raise the rate evenly to this over the length of the test
  -z, --duration 2m    Length of the test (default for a URL: 10s)
  -H "Name: value"     Header to send, only with a URL; repeat for several
  --note "text"        Shown with the result, to tell runs apart
  --label key=value    Shown with the result, for example version=1.4.2; repeat for several
  --fail-fast          Do not run the other scenarios after one fails
  --pause 30s          Wait this long between two scenarios
  --config file        Config to use (default: the nearest edgeload.config.ts)
  --md, --csv, --json  Print only the results, as Markdown, CSV or JSON Lines, to pipe them to
                       another command. Everything else goes to standard error
  --send [slack]       Send the results to slack, github or datadog; repeat for several.
                       Without a name, to every destination in send of your config
                       github comments on the pull request; github:123 sets its number
                       With edgeload report, sends the last test
  --version, --help

The requests come from this computer. To send them from several regions at once:
  --on cloudflare      Send from Cloudflare Workers in your own account
  --on lambda          Send from AWS Lambda in your own account
  --region apac        Where to send from; repeat for several (default: wnam, weur, apac)
                       One of wnam, enam, sam, weur, eeur, apac, oc, afr, me
                       With --on lambda, also a region of AWS such as ap-northeast-1
  --rate-per-runner n  Lower this when iterations are skipped
  -y, --yes            Create it without asking first, for example in CI

eload is a shorter name for the same command.`;

/** The commands to type next. */
export const afterInit = (dir?: string, url?: string) => [
  ...(dir ? [`cd ${dir}`] : []),
  url ? "Edit the rate and the scenarios in edgeload.config.ts" : "Set your URL in edgeload.config.ts",
  `${COMMAND} run`,
].map((step, i) => `  ${i + 1}. ${step}`).join("\n");

const PLACES = ["cloudflare", "lambda"] as const;
/** Where the requests come from, other than this computer. */
export type Place = typeof PLACES[number];

function parsePlace(value?: string) {
  const place = PLACES.find((known) => known === value);
  if (value !== undefined && !place) throw new Error(`Unknown --on ${value}. Expected ${PLACES.join(" or ")}`);
  return place;
}

/** Cloudflare only takes hints, which are not regions of AWS. */
export function checkRegions(place: Place, regions: Region[] = []) {
  const wrong = place === "cloudflare" && regions.find((region) => !isHint(region));
  if (wrong) throw new Error(`${wrong} is a region of AWS. With --on cloudflare, use ${HINTS.join(", ")}`);
}

export interface RunFlags { overrides: Overrides; note?: string; labels: Record<string, string>; format?: Format; send: Choice[]; failFast: boolean; pause?: string; on?: Place; yes: boolean }

type Command = { command: "help" } | { command: "version" } | {
  command: "init"; path?: string; url?: string;
} | {
  command: "deploy"; on: Place; config?: string; yes: boolean;
} | {
  command: "delete"; on: Place; config?: string;
} | {
  command: "report"; url?: string; id?: string; list?: true; all?: true; labels?: Record<string, string>; config?: string; format?: Format; last?: number; send: Choice[];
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

const ID = /^\d{8}-\d{6}$/;

function parseReport(values: Record<string, unknown>, given: string[], send: Choice[], format?: Format): Command {
  const { config, last, list, label, all } = values;
  const other = Object.keys(values).find((flag) => !["config", "last", "list", "all", "label", "send", ...FORMATS].includes(flag));
  if (other) throw new Error(`--${other} is not available with edgeload report`);
  const [url, ...urls] = given.filter(isUrl);
  const [id, ...ids] = given.filter((value) => !isUrl(value));
  if (urls.length || ids.length || (url !== undefined && config !== undefined)) throw new Error(help);
  if (id !== undefined && !ID.test(id)) throw new Error(`${id} is not the ID of a run. See the IDs with edgeload report --list`);
  if (list && (id !== undefined || format || send.length)) throw new Error("--list shows the IDs only. Use it without an ID, a format or --send");
  if (all && (id !== undefined || last !== undefined || send.length)) throw new Error("--all prints every run. Use it without an ID, --last or --send");
  const count = last === undefined ? undefined : Number(last);
  if (count !== undefined && !(Number.isSafeInteger(count) && count > 0)) throw new Error("--last must be a positive integer");
  const labels = Array.isArray(label) && label.length ? parseLabels(label) : undefined;
  return {
    command: "report", url, send, ...(id && { id }), ...(list ? { list: true as const } : {}), ...(all ? { all: true as const } : {}), ...(labels && { labels }), ...(format && { format }),
    config: typeof config === "string" ? config : undefined, last: count ?? (id || all || list ? undefined : 1),
  };
}

export function parseCommand(args: string[]): Command {
  const { values, positionals: [command, path, ...extra] } = parseArgs({
    args: nameSend(args), allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      rate: { type: "string", short: "q" },
      "ramp-to": { type: "string" },
      concurrency: { type: "string", short: "c" },
      "rate-per-runner": { type: "string" },
      duration: { type: "string", short: "z" },
      region: { type: "string", multiple: true },
      header: { type: "string", short: "H", multiple: true },
      note: { type: "string" },
      label: { type: "string", multiple: true },
      send: { type: "string", multiple: true },
      "fail-fast": { type: "boolean" },
      pause: { type: "string" },
      last: { type: "string" },
      list: { type: "boolean" },
      all: { type: "boolean" },
      md: { type: "boolean" },
      csv: { type: "boolean" },
      json: { type: "boolean" },
      on: { type: "string" },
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
  const send = [...new Set(values.send)].map(parseDestination);
  if (command === "report") return parseReport(values, names, send, format);
  if (values.last !== undefined) throw new Error("--last is only available with edgeload report");
  const bare = command === "deploy" || command === "delete";
  if (url ? names.length || values.config !== undefined : (command !== "init" && !bare && command !== "run") || names.some(isUrl) || (bare && names.length > 0)) throw new Error(help);
  if (!url && values.header) throw new Error("-H is only available with a URL. Set headers in your config");
  if (command === "init" || (bare && Object.keys(values).some((flag) => flag !== "config" && flag !== "on" && !(command === "deploy" && flag === "yes")))) {
    throw new Error("Run flags are only available with a URL or edgeload run");
  }
  if (values.cloud) throw new Error("--cloud is now --on cloudflare");
  const { yes = false } = values;
  const on = parsePlace(values.on);
  if (command === "deploy" || command === "delete") {
    if (!on) throw new Error(`Add --on ${PLACES.join(" or --on ")}`);
    return command === "deploy" ? { command, on, config: values.config, yes } : { command, on, config: values.config };
  }
  const cloudOnly = (["region", "rate-per-runner", "yes"] as const).find((flag) => values[flag] !== undefined);
  if (cloudOnly && !on) throw new Error(`--${cloudOnly} is only available with --on`);
  const overrides: Overrides = {};
  if (values.rate !== undefined) overrides.rate = positive("--rate", values.rate);
  if (values.concurrency !== undefined) {
    overrides.concurrency = positive("--concurrency", values.concurrency);
  }
  if (values["ramp-to"] !== undefined) overrides.rampTo = positive("--ramp-to", values["ramp-to"]);
  if (values["rate-per-runner"] !== undefined) {
    overrides.ratePerRunner = positive("--rate-per-runner", values["rate-per-runner"]);
  }
  if (values.duration !== undefined) {
    if (!/^0*[1-9]\d*[smh]$/.test(values.duration) || !Number.isSafeInteger(Number(values.duration.slice(0, -1)))) {
      throw new Error("--duration must be a positive integer followed by s, m, or h");
    }
    overrides.duration = values.duration;
  }
  if (values.pause !== undefined) {
    if (url) throw new Error("--pause is only available with edgeload run");
    milliseconds(values.pause);
  }
  if (values.region) overrides.regions = values.region.map((value) => {
    if (!isHint(value) && !isAws(value)) throw new Error(`Unknown region: ${value}`);
    return value;
  });
  if (on) checkRegions(on, overrides.regions);
  const flags = {
    overrides, labels: parseLabels(values.label ?? []), send, failFast: values["fail-fast"] ?? false, yes, ...(on && { on }), ...(format && { format }),
    ...(values.note !== undefined && { note: values.note }), ...(values.pause !== undefined && { pause: values.pause }),
  };
  return url ? { command: "url", url: new URL(url).href, headers: parseHeaders(values.header ?? []), ...flags } : { command: "run", names, config: values.config, ...flags };
}
