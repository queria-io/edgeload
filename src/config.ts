import type { Http, Options } from "./protocol.js";

export type { Http, Options, Region } from "./protocol.js";

/** What one iteration does: a GET request to `url`, or your own steps in `run`. */
type Steps = {
  url: string;
  run?: never;
} | {
  /** `env` holds the environment variables named by `secrets`. */
  run: (http: Http, env: Record<string, string>) => Promise<unknown>;
  url?: never;
};

export type Scenario = Options & Steps;

export interface Config {
  /** Worker name. Default: "edgeload". */
  name?: string;
  /** Hostnames that `run` may send requests to. The host of each `url` is added. */
  hosts?: string[];
  /** Cloudflare account to deploy to. Default: CLOUDFLARE_ACCOUNT_ID, or the account Wrangler picks. */
  accountId?: string;
  /** Environment variables to pass to `run`, uploaded as Worker secrets. */
  secrets?: string[];
  /** The scenarios by name. `edgeload run` runs them in this order. */
  scenarios: Record<string, Scenario>;
}

/** Gives your editor the types of the config. */
export const defineConfig = (config: Config) => config;
