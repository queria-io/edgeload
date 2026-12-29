// The contract between the edgeload CLI and the deployed Worker.
// Both sides import this file; change it only together with both sides.
import type { Wire } from "./worker/stats";

/** A region of AWS, such as "ap-northeast-1". */
export type AwsRegion = `${string}-${string}-${number}`;

/** Durable Object location hints accepted by Cloudflare. With Lambda, each stands for one region of AWS. */
export type Hint =
  | "wnam"
  | "enam"
  | "sam"
  | "weur"
  | "eeur"
  | "apac"
  | "oc"
  | "afr"
  | "me";

export type Region = Hint | AwsRegion;

export interface Stage {
  /** Scenario iterations started per second, summed over all regions. */
  rate: number;
  /** Raises or lowers the rate evenly from `rate` to this over the duration. */
  rampTo?: number;
  /** Length, e.g. "30s", "2m", "1h". */
  duration: string;
}

/** What a run must meet to pass. */
export interface Pass {
  /** The longest response time allowed, e.g. "500ms". */
  p50?: string;
  p75?: string;
  p90?: string;
  p95?: string;
  p99?: string;
  max?: string;
  /** The highest share of failed requests allowed (0..1). */
  errorRate?: number;
}

/**
 * One rate for the whole test, or stages with a rate each, one after another. Or `concurrency`: this many iterations
 * at a time, each starting when the one before has ended, which sends as much as the target answers.
 */
type Load = Stage & { stages?: never; concurrency?: never }
  | { stages: Stage[]; rate?: never; rampTo?: never; duration?: never; concurrency?: never }
  | { concurrency: number; duration: string; rate?: never; rampTo?: never; stages?: never };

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
   * Iterations one runner starts per second at most. On Cloudflare up to 50, the default: a runner has 6 requests
   * in flight at most, so lower this for a target slower than about 120 ms, and more runners share the rate.
   * On Lambda up to 200, the default, with 500 requests in flight.
   */
  ratePerRunner?: number;
};

/** Settings that the flags of the CLI replace. `rate` and `duration` also replace the stages, and `rate` a ramp. */
export type Overrides = Partial<Stage & Pick<Options, "abortOnErrorRate" | "regions" | "ratePerRunner"> & { concurrency: number }>;

/** Whether a response is right. It gets a copy, so the scenario can still read the body. */
export type Check = (response: Response) => boolean | Promise<boolean>;

export interface HttpInit extends RequestInit {
  /** What the result calls the endpoint. Default: the method and the path, with `{id}` for numbers and UUIDs. */
  name?: string;
  /** Without a truthy answer, the request counts as failed. Not called for a 4xx or 5xx status, which already does. */
  check?: Check;
}

/** Minimal HTTP client passed to the `run` of a scenario. */
export interface Http {
  get(url: string, init?: HttpInit): Promise<Response>;
  post(url: string, body?: BodyInit | null, init?: HttpInit): Promise<Response>;
  request(method: string, url: string, init?: HttpInit): Promise<Response>;
}

/** Module specifier the Worker uses to import the user's config. The CLI maps it to the file; tests map it to a fixture. */
export const CONFIG_MODULE = "edgeload-config";

/** Iterations a runner has in flight at most: Cloudflare allows 6 simultaneous outbound connections. */
export const MAX_IN_FLIGHT = 6;

/** Worker bindings. The CLI writes them into the generated wrangler config. */
export const BINDINGS = {
  runner: { binding: "RUNNER", className: "Runner" },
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
//   GET  /health                                -> 200 WorkerVars.DEPLOYED
//   POST /deploys/:deployed/runs/:id
//                       body: RunnersRequest    -> 200 Ready, Started or Readings; 400 for a request it cannot
//                                                  follow, 404 from any other version
//
// The CLI leads the run: it places the runners, reads what they measured, and ends the run. The Worker passes
// each request on to the runners and keeps nothing itself. A request URL whose host is not in ALLOWED_HOSTS
// fails that request with error kind "host_not_allowed".

/** Where the runners of a run are: `runners` of them in each region. */
export interface Placement { regions: Hint[]; runners: number }

/** What the runners of a run start with. The times are in milliseconds. */
export interface StartRunners {
  ask: "start";
  /** Name of the scenario in the config. */
  scenario: string;
  /** What `setup` returned. Kept only while the run lasts. */
  values: Record<string, unknown>;
  /** The load of all runners together. Empty with `concurrency`. */
  stages: Paced[];
  /** Instead of the stages: this many iterations at a time, of all runners together. */
  concurrency?: number;
  durationMs: number;
  timeoutMs: number;
}

/**
 * "version": whether every runner has this version. "read": what they measured. "close": no request starts any
 * more. "stop": ends the open requests; the runners forget the run a minute later.
 */
export type RunnersRequest = Placement & ({ ask: "version" | "read" | "close" | "stop" } | StartRunners);

export interface Ready { ready: boolean }

/** By the clock of the Worker. */
export interface Started { startedAt: number; now: number }

export interface Readings {
  /** What the runners of each region measured, in the order of `regions`. */
  regions: Wire[];
  /** Responses are still due. */
  pending: boolean;
  /** Some runner stopped because nothing asked it for a minute. */
  unwatched: boolean;
}

export interface StartRunRequest {
  /** Name of the scenario in the config. */
  scenario: string;
  /** What `setup` returned. Kept only while the run lasts. */
  values?: Record<string, unknown>;
  /** Overrides for the bundled options (e.g. from CLI flags). */
  overrides?: Overrides;
}

export type RunState = "starting" | "running" | "done" | "aborted" | "stopped";

export interface LatencySummary {
  min: number;
  mean: number;
  p50: number;
  p75: number;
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
  /** Failed requests by kind: "status_5xx", "status_4xx", "timeout", "network", "host_not_allowed", "check_failed", "script_error". */
  errors: Record<string, number>;
  /** Requests per second actually achieved over the elapsed time. */
  achievedRps: number;
  /** Request latency in milliseconds. Null before the first response. */
  latencyMs: LatencySummary | null;
  /** Responses by response time, counted exactly. */
  responses: { under800ms: number; from800To1200ms: number; from1200ms: number };
}

/** The requests to one endpoint, from all regions. */
export interface EndpointStatus extends Pick<Totals, "requests" | "errors" | "latencyMs"> {
  /** Such as "GET /items/{id}". */
  name: string;
}

/** The requests of the iterations that started in one stage, from all regions. */
export interface StageStatus extends Pick<Totals, "requests" | "errors" | "latencyMs"> {
  /** Such as "10/s to 100/s over 30s". */
  load: string;
}

export interface RegionStatus extends Totals {
  /** "local" for the computer that runs the CLI. */
  region: Region | "local";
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
  /** In the order of their first requests. */
  endpoints: EndpointStatus[];
  /** One for each stage, in their order. Empty for a run of one stage. */
  stages: StageStatus[];
}

/** Response times and throughput between two moments of a run. */
export interface Point {
  /** End of the interval, from the start of the run. */
  elapsedMs: number;
  rps: number;
  p50: number | null;
  p95: number | null;
}

/** A stage of the load with its length in milliseconds. */
export interface Paced { rate: number; rampTo?: number; durationMs: number }

/** What the user says about a run. */
export interface About {
  /** The name of the test. Its runs are kept together. */
  name: string;
  /** The name of the scenario, or the URL. */
  scenario: string;
  note: string;
  labels: Record<string, string>;
  /** The ID of the `edgeload run` that this result is of, from the time it started in UTC: "20261229T013000". The same for all its scenarios. */
  runId: string;
}

/** A finished run: one line of runs.jsonl. Other tools read it, so fields are only added, never renamed. */
export interface Run extends About, Totals, Pick<RunStatus, "id" | "options" | "elapsedMs" | "distribution" | "regions" | "endpoints">, Partial<Pick<RunStatus, "stages">> {
  startedAt: string;
  endedAt: string;
  result: string;
  /** Why it did not end well. */
  reason?: string;
  /** Such as "10/s to 200/s over 30s, then 200/s for 2m". */
  load: string;
  /** Failed requests / requests (0..1). */
  errorRate: number;
  /** The course of the run. */
  series: Point[];
}

/** A run that has ended, with its course. */
export interface Finished { status: RunStatus; series: Point[] }
