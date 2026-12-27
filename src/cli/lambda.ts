import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build, type BuildOptions } from "esbuild";
import { version } from "../../package.json";
import { fromWire, type Invocation, type Ready, type Slice, type Wire } from "../lambda/protocol";
import { errorRate } from "../outcome";
import { CONFIG_MODULE, type AwsRegion, type Hint, type Region, type RunStatus } from "../protocol";
import { distribution } from "../worker/histogram";
import { isHint, validate } from "../worker/options";
import { point, seriesInterval, type Measured } from "../worker/series";
import { add, stats, totals, type Stats } from "../worker/stats";
import { AwsError, zip, type Aws } from "./aws";
import { confirm } from "./deploy";
import { inRoute53, ownershipHelp, verifyTargets } from "./guard";
import { optionsFor } from "./local";
import { BUNDLE, ROOT, ensureVerificationToken, readOptional, readSecrets, type Project } from "./project";
import { Rejected, type Sender } from "./run";

const REGION_OF: Record<Hint, AwsRegion> = {
  wnam: "us-west-2", enam: "us-east-1", sam: "sa-east-1", weur: "eu-west-1", eeur: "eu-central-1",
  apac: "ap-northeast-1", oc: "ap-southeast-2", afr: "af-south-1", me: "me-south-1",
};

export const awsRegions = (regions: Region[]) => [...new Set(regions.map((region) => isHint(region) ? REGION_OF[region] : region))];

const FUNCTION = {
  Runtime: "nodejs24.x", Handler: "index.handler",
  // One whole vCPU.
  MemorySize: 1769,
  // Node.js gives up on an answer after 300 seconds.
  Timeout: 270,
};
const ARCHITECTURE = "arm64";
const TRUST = {
  Version: "2012-10-17",
  Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
};

/** The regions with a function and the version of each, as far as this computer knows. */
type Deployed = Record<string, string>;

const statePath = (dir: string) => join(dir, ".edgeload", "lambda.json");
const readState = async (dir: string): Promise<Deployed> => JSON.parse(await readOptional(statePath(dir)) ?? "{}");
const saveState = async (dir: string, state: Deployed) => {
  await mkdir(join(dir, ".edgeload"), { recursive: true });
  await writeFile(statePath(dir), JSON.stringify(state) + "\n");
};

const fingerprint = ({ settings: { name, hosts }, code }: Project) =>
  createHash("sha256").update(JSON.stringify([version, FUNCTION, name, hosts, code])).digest("hex");

const functionPath = (name: string) => `/2015-03-31/functions/${name}`;

const unless = (...codes: string[]) => (error: unknown) => {
  if (!(error instanceof AwsError && codes.includes(error.code))) throw error;
  return undefined;
};

export const lambdaBundle = (config: string) => ({
  ...BUNDLE, entryPoints: [join(ROOT, "src/lambda/index.ts")], write: false, minify: true,
  alias: { ...BUNDLE.alias, [CONFIG_MODULE]: config }, external: ["node:*"],
}) satisfies BuildOptions;

const ACTIVE_MS = 60_000;

async function waitUntilActive({ lambda }: Aws, region: string, name: string) {
  const until = Date.now() + ACTIVE_MS;
  for (;;) {
    const { State, StateReason, LastUpdateStatus, LastUpdateStatusReason } = await lambda(region, "GET", `${functionPath(name)}/configuration`);
    if (State === "Failed" || LastUpdateStatus === "Failed") throw new Error(`AWS could not create the function in ${region}: ${StateReason ?? LastUpdateStatusReason}`);
    if (State === "Active" && LastUpdateStatus === "Successful") return;
    if (Date.now() >= until) throw new Error(`The function in ${region} did not become ready. Run the command again`);
    await delay(500);
  }
}

async function ensureRole({ query }: Aws, name: string) {
  const found = await query("iam", { Action: "GetRole", RoleName: name }).catch(unless("NoSuchEntity"));
  const xml = found ?? await query("iam", { Action: "CreateRole", RoleName: name, AssumeRolePolicyDocument: JSON.stringify(TRUST) });
  const arn = /<Arn>([^<]+)<\/Arn>/.exec(xml)?.[1];
  if (!arn) throw new Error("AWS did not return the role");
  return arn;
}

/** Its number, its alias if there is one, and the profile, so that nobody deploys to the account of another company by mistake. */
async function describeAccount({ query }: Aws) {
  const [identity, aliases] = await Promise.all([
    query("sts", { Action: "GetCallerIdentity" }),
    // Not everyone may read the alias.
    query("iam", { Action: "ListAccountAliases" }).catch(() => ""),
  ]);
  const alias = /<member>([^<]+)<\/member>/.exec(aliases)?.[1];
  const from = process.env.AWS_ACCESS_KEY_ID ? "from AWS_ACCESS_KEY_ID" : `profile ${process.env.AWS_PROFILE ?? "default"}`;
  return `${/<Account>(\d+)<\/Account>/.exec(identity)?.[1]} (${alias ? `${alias}, ` : ""}${from})`;
}

/** A new role takes some seconds until Lambda can use it. */
async function create(aws: Aws, region: string, body: Record<string, unknown>) {
  const until = Date.now() + ACTIVE_MS;
  for (;;) {
    try {
      return await aws.lambda(region, "POST", "/2015-03-31/functions", body);
    } catch (error) {
      if (!(error instanceof AwsError && error.message.includes("cannot be assumed")) || Date.now() >= until) throw error;
      await delay(1_000);
    }
  }
}

/** Creates or updates the function in the regions that do not have this version yet. */
export async function deployLambda(aws: Aws, project: Project, regions: AwsRegion[], yes: boolean) {
  const { dir, file, settings: { name, hosts } } = project;
  const state = await readState(dir);
  const current = fingerprint(project);
  const missing = regions.filter((region) => state[region] !== current);
  if (!missing.length) return;

  const verifyToken = await ensureVerificationToken(dir);
  const { allowed, rejected, unverified } = await verifyTargets(hosts, {
    verifyToken, apiToken: process.env.CLOUDFLARE_API_TOKEN, owns: inRoute53(aws.route53),
  });
  if (rejected.length) throw new Error(rejected.map(({ host, reason }) => `${host}: ${reason}`).join("\n"));
  if (unverified.length) throw new Error(ownershipHelp(unverified, verifyToken, "aws"));

  const { outputFiles } = await build(lambdaBundle(file));
  const ZipFile = zip("index.mjs", outputFiles.map(({ text }) => text).join("")).toString("base64");
  const added = regions.filter((region) => state[region] === undefined);
  if (added.length) {
    await confirm([
      "This creates in your AWS account:",
      `  Account:   ${await describeAccount(aws)}`,
      `  Functions: ${name} in ${added.join(", ")}`,
      `  IAM role:  ${name} (without permissions)`,
      `  Sends to:  ${allowed.join(", ")}`,
      "They stay in the account until you run edgeload delete --on lambda.",
    ], yes);
  }
  console.error("Deploying to AWS Lambda");
  // Saved first, so that edgeload delete also finds what an interrupted deploy has created.
  const known = { ...state, ...Object.fromEntries(missing.map((region) => [region, ""])) };
  await saveState(dir, known);
  const Role = await ensureRole(aws, name);
  const Environment = { Variables: { ALLOWED_HOSTS: allowed.join(","), DEPLOYED: current } };
  const results = await Promise.allSettled(missing.map(async (region) => {
    const path = functionPath(name);
    if (await aws.lambda(region, "GET", `${path}/configuration`).catch(unless("ResourceNotFoundException"))) {
      await waitUntilActive(aws, region, name);
      await aws.lambda(region, "PUT", `${path}/code`, { ZipFile, Architectures: [ARCHITECTURE] });
      await waitUntilActive(aws, region, name);
      await aws.lambda(region, "PUT", `${path}/configuration`, { ...FUNCTION, Role, Environment });
    } else {
      await create(aws, region, { ...FUNCTION, FunctionName: name, Role, Environment, Architectures: [ARCHITECTURE], Code: { ZipFile } });
    }
    await waitUntilActive(aws, region, name);
  }));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  await saveState(dir, { ...known, ...Object.fromEntries(missing.map((region) => [region, current])) });
}

/** Deletes the functions and the role. */
export async function undeployLambda(aws: Aws, { dir, settings: { name } }: Project, regions: AwsRegion[]) {
  const state = await readState(dir);
  await Promise.all([...new Set([...Object.keys(state), ...regions])].map((region) =>
    aws.lambda(region, "DELETE", functionPath(name)).catch(unless("ResourceNotFoundException"))));
  await aws.query("iam", { Action: "DeleteRole", RoleName: name }).catch(unless("NoSuchEntity"));
  await saveState(dir, {});
}

/** The test is sent in parts of this length, each by new invocations. So the load ends soon after Ctrl+C, or when this computer is gone. */
const SLICE_MS = 5_000;
/** How early a part is invoked, so that a new instance is ready in time. */
const LEAD_MS = 1_500;
const START_MS = 3_000;
/** How long to wait for the parts under way after a stop. */
const STOP_MS = SLICE_MS + LEAD_MS + 3_000;
const MIN_REQUESTS = 100;
/** Long enough that invocations sent together are under way together, each in an instance of its own. */
const HOLD_MS = 500;

/** Starts the instances for the test. Returns how far the clock of the function is ahead of this computer. */
async function prepare({ lambda }: Aws, region: string, name: string, instances: number, deployed?: string) {
  const invoke = (invocation: Invocation): Promise<Ready> => lambda(region, "POST", `${functionPath(name)}/invocations`, invocation);
  // A new instance can take longer than the lead of a part, which would then start late.
  await Promise.all(Array.from({ length: instances }, () => invoke({ holdMs: HOLD_MS })));
  const sentAt = Date.now();
  const ready = await invoke({});
  const offset = ready.now - (sentAt + Date.now()) / 2;
  if (ready.deployed !== deployed) throw new Error(`The function in ${region} has a different version, for example from another computer. Run edgeload deploy --on lambda`);
  return offset;
}

/** New accounts can run only a few functions at the same time. */
async function checkConcurrency({ lambda }: Aws, region: string, needed: number) {
  const settings = await lambda(region, "GET", "/2016-08-19/account-settings").catch(unless("AccessDeniedException"));
  const free: number = settings?.AccountLimit?.UnreservedConcurrentExecutions ?? Infinity;
  if (needed > free) {
    throw new Rejected(`This test needs ${needed} functions at the same time in ${region}, but your account allows ${free}. Lower --rate, or ask AWS for a higher quota of concurrent executions`);
  }
}

/** Sends the requests from the functions that are deployed. This computer starts them and adds up their results. */
export const lambda = (aws: Aws, { dir, config, settings }: Project): Sender => async (request) => {
  const { options: given } = optionsFor(config, request);
  const { regions: places, stages, maxRate, durationMs, timeoutMs, ratePerRunner } = validate(given);
  const regions = awsRegions(places);
  const options = { ...given, regions };
  const { name } = settings;
  const runners = Math.max(1, Math.ceil(maxRate / regions.length / ratePerRunner));
  const values = { ...readSecrets(settings), ...request.values };
  const deployed = await readState(dir);
  const offsets = await Promise.all(regions.map(async (region) => {
    // The instances of one part are still busy when those of the next one start.
    const instances = 2 * runners;
    await checkConcurrency(aws, region, instances);
    return prepare(aws, region, name, instances, deployed[region]);
  }));

  const count = Math.ceil(durationMs / SLICE_MS);
  const byRegion = regions.map(() => stats());
  const bySlice: Stats[] = [];
  const settled: number[] = [];
  const parts: Promise<void>[] = [];
  const startedAt = Date.now() + START_MS;
  const startOf = (slice: number) => Math.min(durationMs, slice * SLICE_MS);
  let ending: { state: RunStatus["state"]; reason?: string } | undefined;
  const wake = new AbortController();
  const abandoned = new AbortController();
  setMaxListeners(0, abandoned.signal);
  const end = (state: RunStatus["state"], reason?: string) => {
    ending ??= { state, reason };
    wake.abort();
  };

  async function invoke(slice: number, place: number, runner: number) {
    const region = regions[place] ?? "";
    const part: Slice = {
      scenario: request.scenario, values, durationMs, timeoutMs,
      stages: stages.map((stage) => ({ ...stage, rate: stage.rate / regions.length / runners })),
      phase: (runner * regions.length + place) / (regions.length * runners),
      startedAt: startedAt + (offsets[place] ?? 0), fromMs: startOf(slice), toMs: startOf(slice + 1),
    };
    const result: Wire = await aws.lambda(region, "POST", `${functionPath(name)}/invocations`, { slice: part } satisfies Invocation, abandoned.signal);
    const recorded = fromWire(result);
    add(byRegion[place] ??= stats(), recorded);
    add(bySlice[slice] ??= stats(), recorded);
  }

  async function start() {
    for (let slice = 0; slice < count && !ending; slice++) {
      await delay(Math.max(0, startedAt + startOf(slice) - LEAD_MS - Date.now()), undefined, { signal: wake.signal }).catch(() => undefined);
      if (ending) return;
      const part = Promise.all(regions.flatMap((_, place) => Array.from({ length: runners }, (_, runner) => invoke(slice, place, runner))));
      parts.push(part.then(() => { settled.push(slice); }, (error) => {
        const reason = error instanceof AwsError && /Throttl|LimitExceeded|TooManyRequests/.test(error.code)
          ? "AWS did not allow more functions at the same time" : error instanceof Error ? error.message : String(error);
        end("aborted", reason);
      }));
    }
  }

  const sending = start();
  let done = false;
  const finished = sending.then(async () => {
    await Promise.race([Promise.all(parts), ...(ending ? [delay(STOP_MS, undefined, { ref: false })] : [])]);
    done = true;
    abandoned.abort();
  });
  /** The length of the test that the results are about. */
  const measuredMs = () => {
    let slices = 0;
    while (settled.includes(slices)) slices++;
    return startOf(ending ? Math.max(slices, bySlice.length) : slices);
  };

  function status(state: RunStatus["state"] = "running", reason?: string): RunStatus {
    const measured = measuredMs();
    const all = stats();
    for (const recorded of byRegion) add(all, recorded);
    return {
      id, state, reason, options, startedAt,
      elapsedMs: state === "running" ? Math.min(durationMs, Math.max(0, Date.now() - startedAt)) : measured,
      total: totals(all, measured), distribution: distribution(all.latency),
      regions: regions.map((region, i) => ({ region, runners, ...totals(byRegion[i] ?? stats(), measured) })),
    };
  }

  const id = crypto.randomUUID();
  return {
    status: status(),
    pollMs: 500,
    async poll(stop) {
      if (stop) end("stopped");
      if (ending) await finished;
      if (done) return status(ending?.state ?? "done", ending?.reason);
      const current = status();
      const limit = options.abortOnErrorRate;
      if (limit !== undefined && current.total.requests >= MIN_REQUESTS && errorRate(current.total) > limit) {
        end("aborted", `error rate ${errorRate(current.total)} > ${limit}`);
      }
      return current;
    },
    async series() {
      const interval = Math.ceil(seriesInterval(durationMs) / SLICE_MS);
      let last: Measured = { elapsedMs: 0, stats: stats() };
      return Array.from({ length: Math.ceil(bySlice.length / interval) }, (_, i) => {
        const to = Math.min(bySlice.length, (i + 1) * interval);
        const now: Measured = { elapsedMs: startOf(to), stats: stats() };
        add(now.stats, last.stats);
        for (const recorded of bySlice.slice(i * interval, to)) add(now.stats, recorded ?? stats());
        const next = point(now, last);
        last = now;
        return next;
      });
    },
  };
};
