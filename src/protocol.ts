// The contract between the edgeload CLI and the deployed Worker.
// Both sides import this file; change it only together with both sides.

/** Durable Object location hints accepted by Cloudflare. */
export type Region =
  | "wnam"
  | "enam"
  | "sam"
  | "weur"
  | "eeur"
  | "apac"
  | "oc"
  | "afr"
  | "me";

/** `options` exported by a scenario file. */
export interface Options {
  /** Scenario iterations started per second, summed over all regions. */
  rate: number;
  /** Test length, e.g. "30s", "2m", "1h". */
  duration: string;
  /** Stop every runner when errors / requests exceeds this (0..1). */
  abortOnErrorRate?: number;
  /** Regions to place runners in. Default: chosen by the Worker. */
  regions?: Region[];
  /** Per-request timeout, e.g. "10s". Default "30s". */
  timeout?: string;
  /**
   * Iterations one runner starts per second at most (up to 50, the default). A runner has 6 requests
   * in flight at most, so lower this for a target slower than about 120 ms: more runners share the rate.
   */
  ratePerRunner?: number;
}

/** Minimal HTTP client passed to the scenario's default export. */
export interface Http {
  get(url: string, init?: RequestInit): Promise<Response>;
  post(url: string, body?: BodyInit | null, init?: RequestInit): Promise<Response>;
  request(method: string, url: string, init?: RequestInit): Promise<Response>;
}

/** Shape of a scenario module after bundling. */
export interface Scenario {
  options: Options;
  /** `env` holds the environment variables named by `secrets` in edgeload.json. */
  default: (http: Http, env: Record<string, string>) => Promise<void>;
}

/**
 * Module specifier the Worker uses to import the user's scenarios, by name.
 * The CLI generates the module; tests map it to a fixture.
 */
export const SCENARIOS_MODULE = "edgeload-scenarios";

/** Iterations a runner has in flight at most: Cloudflare allows 6 simultaneous outbound connections. */
export const MAX_IN_FLIGHT = 6;

/** Worker bindings. The CLI writes them into the generated wrangler config. `since` is the migration that adds the class. */
export const BINDINGS = {
  coordinator: { binding: "COORDINATOR", className: "Coordinator", since: "v1" },
  runner: { binding: "RUNNER", className: "Runner", since: "v1" },
  history: { binding: "HISTORY", className: "History", since: "v2" },
} as const;

export interface WorkerVars {
  /** Bearer token; set with `wrangler secret put EDGELOAD_TOKEN`. */
  EDGELOAD_TOKEN: string;
  /** Comma-separated hostnames the scenario may request. Set by the CLI at deploy. */
  ALLOWED_HOSTS: string;
  /** Comma-separated names of the secrets to pass to the scenario. Set by the CLI at deploy. */
  SCENARIO_SECRETS?: string;
  /** Identifies this deploy, so that the CLI can tell when it has replaced the previous one. Set by the CLI. */
  DEPLOYED?: string;
}

// HTTP API of the Worker. Every request carries
// `Authorization: Bearer <EDGELOAD_TOKEN>`; anything else gets 401.
//
//   GET    /health                             -> 200 WorkerVars.DEPLOYED
//   POST   /runs        body: StartRunRequest  -> 201 RunStatus
//   GET    /runs/:id                           -> 200 RunStatus
//   DELETE /runs/:id                           -> 200 RunStatus (stops all runners)
//
// Without the token, for anyone who has the id of a finished run or of a sequence:
//
//   GET    /r/:id                              -> 200 result page
//
// Options come from the bundled scenario. A request URL whose host is not in
// ALLOWED_HOSTS fails that request with error kind "host_not_allowed".

export interface StartRunRequest {
  /** Name of the bundled scenario. */
  scenario: string;
  /** Random UUID shared by the runs of one command. Its result page lists them all. */
  sequence?: string;
  /** Overrides for the bundled options (e.g. from CLI flags). */
  overrides?: Partial<Options>;
  /** What is tested. Runs with the same title are compared on the result page. */
  title?: string;
  /** Shown on the result page. */
  note?: string;
}

export type RunState = "starting" | "running" | "done" | "aborted" | "stopped";

export interface LatencySummary {
  min: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
}

export interface Totals {
  /** Requests completed (any outcome). */
  requests: number;
  /** Scenario iterations started. */
  iterations: number;
  /** Iterations that could not start on time because the runner was saturated. */
  droppedIterations: number;
  /** Failed requests by kind: "status_5xx", "status_4xx", "timeout", "network", "host_not_allowed", "script_error". */
  errors: Record<string, number>;
  /** Requests per second actually achieved over the elapsed time. */
  achievedRps: number;
  /** Request latency in milliseconds. Null before the first response. */
  latencyMs: LatencySummary | null;
}

export interface RegionStatus extends Totals {
  region: Region;
  runners: number;
}

export interface RunStatus {
  id: string;
  state: RunState;
  /** Why the run ended early, e.g. "error rate 0.07 > 0.05". */
  reason?: string;
  options: Options;
  startedAt: number;
  elapsedMs: number;
  total: Totals;
  /** Responses by response time, fastest first. `upToMs` is the upper end of each range. */
  distribution: { upToMs: number; count: number }[];
  regions: RegionStatus[];
}
