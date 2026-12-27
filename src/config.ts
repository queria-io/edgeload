import type { Http, Options } from "./protocol.js";

export type { Http, Options, Pass, Region, Stage } from "./protocol.js";

/** The environment variables named by `secrets` and what `setup` returned. */
export type Values = Record<string, any>;

/** What one iteration does: a GET request to `url`, or your own steps in `run`. */
type Steps = {
  url: string;
  headers?: Record<string, string> | ((values: Values) => Record<string, string>);
  run?: never;
} | {
  run: (http: Http, values: Values) => Promise<unknown>;
  url?: never;
  headers?: never;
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
  /** Cloudflare account to deploy to. Default: CLOUDFLARE_ACCOUNT_ID, or the account that has the zone of the hosts. */
  accountId?: string;
  /** Environment variables to pass to `run` and `headers`, uploaded as Worker secrets with --on cloudflare. */
  secrets?: string[];
  /**
   * Runs on your computer before each scenario, for example to log in. `run` and `headers` get what it
   * returns, which must be valid as JSON. Its requests are not measured and can go to any host.
   */
  setup?: (env: Record<string, string | undefined>) => Values | Promise<Values>;
  /** The scenarios by name. `edgeload run` runs them in this order. */
  scenarios: Record<string, Scenario>;
}

/** Pauses an iteration, like a user who reads a page. */
export const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Gives your editor the types of the config. */
export const defineConfig = (config: Config) => config;
