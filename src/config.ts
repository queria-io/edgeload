import type { Check, Http, Options, Run } from "./protocol.js";

export type { Check, Http, HttpInit, Options, Pass, Region, Run, Stage } from "./protocol.js";

/** Your own destination for the results. `runs` are those of this command, `all` every run of the test, oldest first. */
export type SendRuns = (runs: Run[], more: { all: Run[]; missing: string[] }) => unknown;

/** The text of a report from all runs of the test, oldest first. Markdown becomes HTML in a file named `.html`. */
export type Report = (runs: Run[]) => string | Promise<string>;

/** The environment variables named by `secrets` and what `setup` returned. */
export type Values = Record<string, any>;

/** What one iteration does: a GET request to `url`, or your own steps in `run`. */
type Steps = {
  url: string;
  headers?: Record<string, string> | ((values: Values) => Record<string, string>);
  /** Whether a response is right, for example `async (res) => (await res.json()).items.length > 0`. */
  check?: Check;
  run?: never;
} | {
  run: (http: Http, values: Values) => Promise<unknown>;
  url?: never;
  headers?: never;
  check?: never;
};

export type Scenario = Options & Steps;

export interface Config {
  /**
   * Name of the test: lowercase letters, digits, dots and hyphens. Its runs are kept in `results/<name>/`, and
   * --on names the Worker or function `edgeload-<name>`. Default: the first host.
   */
  name?: string;
  /** Hostnames that `run` may send requests to. The host of each `url` is added. */
  hosts?: string[];
  /** Cloudflare account to deploy to. Default: CLOUDFLARE_ACCOUNT_ID, or the only account of your login. */
  accountId?: string;
  /** For --on lambda. */
  lambda?: {
    /** ARN of an existing IAM role for the functions. Default: edgeload creates a role named like the function. */
    role?: string;
    /**
     * Subnets and security groups by AWS region, such as `{ "ap-northeast-1": { subnets: ["subnet-0abc"], securityGroups: ["sg-0abc"] } }`.
     * The functions then send from inside the VPC, also to hosts that are not on the public internet.
     */
    vpc?: Record<string, { subnets: string[]; securityGroups: string[] }>;
  };
  /** Environment variables to pass to `run` and `headers`, uploaded as Worker secrets with --on cloudflare. */
  secrets?: string[];
  /**
   * Runs on your computer before each scenario, for example to log in. `run` and `headers` get what it
   * returns, which must be valid as JSON. Its requests are not measured and can go to any host.
   */
  setup?: (env: Record<string, string | undefined>) => Values | Promise<Values>;
  /** Where `--send` sends the results. Without `--send`, nothing is sent. */
  send?: {
    /** `webhook` is the environment variable with the URL. Default: SLACK_WEBHOOK_URL. */
    slack?: { webhook?: string };
    /** The pull request of the workflow or of the current branch. */
    github?: Record<string, never>;
    /** Default for `site`: DD_SITE, or datadoghq.com. */
    datadog?: { site?: string };
    /** Any other name: your own function, for `--send=<name>`. */
    [name: string]: object | SendRuns | undefined;
  };
  /**
   * Your own reports by file name, such as `"report-ja.md"` or `"report.html"`, written beside runs.jsonl after each test.
   * With `template`, the HTML file at that path gets the report in place of `{{content}}` and the runs as JSON in place of `{{runs}}`.
   */
  reports?: Record<string, Report | { content: Report; template: string }>;
  /** How long to wait between two scenarios, such as "30s", so that the target recovers. */
  pause?: string;
  /** The scenarios by name. `edgeload run` runs them in this order. */
  scenarios: Record<string, Scenario>;
}

/** Pauses an iteration, like a user who reads a page. */
export const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** A Markdown table of `rows`. Each column has its heading and what it shows of a row. */
export function table<Row>(rows: Row[], columns: Record<string, (row: Row) => unknown>) {
  const line = (cells: unknown[]) => `| ${cells.map((cell) => String(cell ?? "").replace(/\s+/g, " ").replace(/\|/g, "\\|")).join(" | ")} |`;
  const names = Object.keys(columns);
  return [line(names), line(names.map(() => "---")), ...rows.map((row) => line(Object.values(columns).map((cell) => cell(row))))].join("\n");
}

/** Gives your editor the types of the config. */
export const defineConfig = (config: Config) => config;
