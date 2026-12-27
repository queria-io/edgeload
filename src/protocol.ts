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

export interface Stage {
  /** Scenario iterations started per second, summed over all regions. */
  rate: number;
  /** Length, e.g. "30s", "2m", "1h". */
  duration: string;
}

/** What a run must meet to pass. */
export interface Pass {
  /** The longest response time allowed, e.g. "500ms". */
  p50?: string;
  p90?: string;
  p95?: string;
  p99?: string;
  max?: string;
  /** The highest share of failed requests allowed (0..1). */
  errorRate?: number;
}

/** One rate for the whole test, or stages with a rate each, one after another. */
type Load = Stage & { stages?: never } | { stages: Stage[]; rate?: never; duration?: never };

/** How a scenario runs. */
export type Options = Load & {
  /** Without it, a run fails only when it ends early or when every request fails. */
  pass?: Pass;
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
};

/** Settings that the flags of the CLI replace. `rate` and `duration` also replace the stages. */
export type Overrides = Partial<Stage & Pick<Options, "abortOnErrorRate" | "regions" | "ratePerRunner">>;

/** Minimal HTTP client passed to the `run` of a scenario. */
export interface Http {
  get(url: string, init?: RequestInit): Promise<Response>;
  post(url: string, body?: BodyInit | null, init?: RequestInit): Promise<Response>;
  request(method: string, url: string, init?: RequestInit): Promise<Response>;
}

/** Module specifier the Worker uses to import the user's config. The CLI maps it to the file; tests map it to a fixture. */
export const CONFIG_MODULE = "edgeload-config";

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
//   POST   /deploys/:deployed/runs
//                       body: StartRunRequest  -> 201 RunStatus; 404 from any other version,
//                                                 503 while some region does not have this one yet
//   GET    /runs/:id                           -> 200 RunStatus
//   DELETE /runs/:id                           -> 200 RunStatus (stops all runners)
//
// Without the token, for anyone who has the id of a finished run or of a sequence:
//
//   GET    /r/:id                              -> 200 result page; Markdown if Accept has text/markdown
//   GET    /r/:id.md, /r/:id.json             -> 200 the same as Markdown or data
//
// Options come from the bundled config. A request URL whose host is not in
// ALLOWED_HOSTS fails that request with error kind "host_not_allowed".

export interface StartRunRequest {
  /** Name of the scenario in the config. */
  scenario: string;
  /** Random UUID shared by the runs of one command. Its result page lists them all. */
  sequence?: string;
  /** What `setup` returned. Kept only while the run lasts. */
  values?: Record<string, unknown>;
  /** Overrides for the bundled options (e.g. from CLI flags). */
  overrides?: Overrides;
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
  /** Times a runner restarted. Each time, the results of up to 2 seconds before are missing. */
  restarts: number;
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
