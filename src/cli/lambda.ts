import { createHash } from "node:crypto";
import { setMaxListeners } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build, type BuildOptions } from "esbuild";
import { version } from "../../package.json";
import { MAX_IN_FLIGHT, type Invocation, type Ready, type Slice } from "../lambda/protocol";
import { attempts, errorRate } from "../outcome";
import { CONFIG_MODULE, type AwsRegion, type Hint, type Region, type RunStatus } from "../protocol";
import { distribution } from "../worker/histogram";
import { isHint, stageTexts, validate } from "../worker/options";
import { point, seriesInterval, type Measured } from "../worker/series";
import { portion, share } from "../worker/iteration";
import { add, endpoints, fromWire, stages as stagesOf, stats, totals, type Stats, type Wire } from "../worker/stats";
import { AwsError, zip, type Aws } from "./aws";
import { confirm } from "./deploy";
import { normalizeHost, publicHosts } from "./guard";
import { optionsFor } from "./local";
import { BUNDLE, ensureStateDir, readOptional, readSecrets, type Project } from "./project";
import { ROOT } from "./root";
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

/** What this folder has deployed, as far as this computer knows. */
interface Deployed {
  /** The AWS account and the name of the functions. Unknown for a deploy of edgeload 0.10. */
  account?: string;
  name?: string;
  /** The regions with a function and the version of each. */
  functions: Record<string, string>;
}

const statePath = (dir: string) => join(dir, ".edgeload", "lambda.json");
const readState = async (dir: string): Promise<Deployed> => {
  const saved = JSON.parse(await readOptional(statePath(dir)) ?? "{}");
  // edgeload 0.10 saved only the functions.
  return typeof saved.functions === "object" ? saved : { functions: saved };
};
const saveState = async (dir: string, state: Deployed) => {
  await ensureStateDir(dir);
  await writeFile(statePath(dir), JSON.stringify(state) + "\n");
};

const fingerprint = ({ settings: { name, hosts, lambda }, code }: Project) =>
  createHash("sha256").update(JSON.stringify([version, FUNCTION, name, hosts, code, ...(lambda ? [lambda] : [])])).digest("hex");

/** What edgeload 0.10 attached to the role for a VPC. It also allowed logs, which stayed in the account. */
const VPC_POLICY = "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole";
/** Lets a function create its network interfaces in a VPC, and nothing else. */
const VPC_ACCESS = {
  PolicyName: "vpc",
  PolicyDocument: JSON.stringify({
    Version: "2012-10-17",
    Statement: [{
      Effect: "Allow", Resource: "*",
      Action: [
        "ec2:CreateNetworkInterface", "ec2:DescribeNetworkInterfaces", "ec2:DescribeSubnets", "ec2:DeleteNetworkInterface",
        "ec2:AssignPrivateIpAddresses", "ec2:UnassignPrivateIpAddresses",
      ],
    }],
  }),
};

/** The regions to send from when the config names none: those with a VPC. */
export const vpcRegions = ({ settings: { lambda } }: Pick<Project, "settings">) => lambda?.vpc && Object.keys(lambda.vpc);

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
/** AWS first creates the network interfaces of a function in a VPC. */
const VPC_ACTIVE_MS = 300_000;

async function waitUntilActive({ lambda }: Aws, region: string, name: string, timeout = ACTIVE_MS) {
  const until = Date.now() + timeout;
  for (;;) {
    const { State, StateReason, LastUpdateStatus, LastUpdateStatusReason } = await lambda(region, "GET", `${functionPath(name)}/configuration`);
    if (State === "Failed" || LastUpdateStatus === "Failed") throw new Error(`AWS could not create the function in ${region}: ${StateReason ?? LastUpdateStatusReason}`);
    if (State === "Active" && LastUpdateStatus === "Successful") return;
    if (Date.now() >= until) throw new Error(`The function in ${region} did not become ready. Run the command again`);
    await delay(500);
  }
}

async function ensureRole({ query }: Aws, name: string, vpc: boolean) {
  const found = await query("iam", { Action: "GetRole", RoleName: name }).catch(unless("NoSuchEntity"));
  const xml = found ?? await query("iam", { Action: "CreateRole", RoleName: name, AssumeRolePolicyDocument: JSON.stringify(TRUST) });
  const arn = /<Arn>([^<]+)<\/Arn>/.exec(xml)?.[1];
  if (!arn) throw new Error("AWS did not return the role");
  if (vpc) await query("iam", { Action: "PutRolePolicy", RoleName: name, ...VPC_ACCESS });
  return arn;
}

/** The number of the AWS account of the credentials. */
const accountOf = async ({ query }: Aws) => /<Account>(\d+)<\/Account>/.exec(await query("sts", { Action: "GetCallerIdentity" }))?.[1] ?? "";

/** Its number, its alias if there is one, and the profile, so that nobody deploys to the account of another company by mistake. */
async function describeAccount({ query }: Aws, account: string) {
  // Not everyone may read the alias.
  const aliases = await query("iam", { Action: "ListAccountAliases" }).catch(() => "");
  const alias = /<member>([^<]+)<\/member>/.exec(aliases)?.[1];
  const from = process.env.AWS_ACCESS_KEY_ID ? "from AWS_ACCESS_KEY_ID" : `profile ${process.env.AWS_PROFILE ?? "default"}`;
  return `${account} (${alias ? `${alias}, ` : ""}${from})`;
}

/** A new role or a new permission of it takes some seconds until Lambda can use it. */
async function settled<T>(work: () => Promise<T>) {
  const until = Date.now() + ACTIVE_MS;
  for (;;) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof AwsError && /cannot be assumed|does not have permissions/.test(error.message)) || Date.now() >= until) throw error;
      await delay(1_000);
    }
  }
}

/** One folder deploys one set of functions, so that edgeload delete finds everything it has created. */
function sameDeployment({ account, name, functions }: Deployed, now: { account: string; name: string }) {
  if (!Object.keys(functions).length) return;
  const elsewhere = account !== undefined && account !== now.account;
  if (!elsewhere && (name === undefined || name === now.name)) return;
  throw new Error(`This folder has deployed ${name ?? now.name}${elsewhere ? ` to the AWS account ${account}, and your credentials are of ${now.account}` : `, and the config now names ${now.name}`}. ` +
    `Delete it first with edgeload delete --on lambda${elsewhere ? ", with the credentials of that account" : ""}`);
}

/** Creates or updates the function in the regions that do not have this version yet. */
export async function deployLambda(aws: Aws, project: Project, regions: AwsRegion[], yes: boolean, force = false) {
  const { dir, file, settings: { name, hosts, lambda: { role, vpc } = {} } } = project;
  const outside = vpc && regions.filter((region) => !vpc[region]);
  if (outside?.length) throw new Error(`lambda.vpc has no subnets for ${outside.join(", ")}. Add them, or choose the regions with --region`);
  const { functions: state, ...saved } = await readState(dir);
  const account = await accountOf(aws);
  sameDeployment({ ...saved, functions: state }, { account, name });
  const current = fingerprint(project);
  // The functions can differ from what this computer knows, for example after a deploy from another one.
  const missing = force ? regions : regions.filter((region) => state[region] !== current);
  if (!missing.length) return;

  // Inside a VPC, a host can have an internal name or an IP address.
  const allowed = vpc ? hosts.map(normalizeHost) : publicHosts(hosts);
  const vpcConfig = (region: string) => ({ SubnetIds: vpc?.[region]?.subnets ?? [], SecurityGroupIds: vpc?.[region]?.securityGroups ?? [] });
  const timeout = vpc ? VPC_ACTIVE_MS : ACTIVE_MS;
  const { outputFiles } = await build(lambdaBundle(file));
  const ZipFile = zip("index.mjs", outputFiles.map(({ text }) => text).join("")).toString("base64");
  const added = regions.filter((region) => state[region] === undefined);
  if (added.length) {
    await confirm([
      "This creates in your AWS account:",
      `  Account:   ${await describeAccount(aws, account)}`,
      `  Functions: ${name} in ${added.join(", ")}`,
      role ? `  IAM role:  none, the functions use ${role}`
        : `  IAM role:  ${name} (${vpc ? "may only create network interfaces in the VPC" : "without permissions"})`,
      ...(vpc ? added.map((region) => `  VPC:       ${vpc[region]?.subnets.join(", ")} with ${vpc[region]?.securityGroups.join(", ")} in ${region}`) : []),
      `  Sends to:  ${allowed.join(", ")}`,
      "They stay in the account until you run edgeload delete --on lambda.",
    ], yes);
  }
  console.error(vpc ? "Deploying to AWS Lambda. AWS takes a few minutes to connect a function to a VPC" : "Deploying to AWS Lambda");
  // Saved first, so that edgeload delete also finds what an interrupted deploy has created.
  const known = { ...state, ...Object.fromEntries(missing.map((region) => [region, ""])) };
  await saveState(dir, { account, name, functions: known });
  const Role = role ?? await ensureRole(aws, name, vpc !== undefined);
  const Environment = { Variables: { ALLOWED_HOSTS: allowed.join(","), DEPLOYED: current } };
  const results = await Promise.allSettled(missing.map(async (region) => {
    const path = functionPath(name);
    if (await aws.lambda(region, "GET", `${path}/configuration`).catch(unless("ResourceNotFoundException"))) {
      await waitUntilActive(aws, region, name, timeout);
      await aws.lambda(region, "PUT", `${path}/code`, { ZipFile, Architectures: [ARCHITECTURE] });
      await waitUntilActive(aws, region, name, timeout);
      await settled(() => aws.lambda(region, "PUT", `${path}/configuration`, { ...FUNCTION, Role, Environment, VpcConfig: vpcConfig(region) }));
    } else {
      await settled(() => aws.lambda(region, "POST", "/2015-03-31/functions",
        { ...FUNCTION, FunctionName: name, Role, Environment, Architectures: [ARCHITECTURE], Code: { ZipFile }, ...(vpc && { VpcConfig: vpcConfig(region) }) }));
    }
    await waitUntilActive(aws, region, name, timeout);
  }));
  for (const result of results) if (result.status === "rejected") throw result.reason;
  await saveState(dir, { account, name, functions: { ...known, ...Object.fromEntries(missing.map((region) => [region, current])) } });
}

/** How many network interfaces Lambda still keeps in a VPC for the functions of a name. */
const interfaces = async (aws: Aws, name: string, regions: { region: string; known: boolean }[]) =>
  (await Promise.all(regions.map(({ region, known }) => aws.ec2(region, {
    Action: "DescribeNetworkInterfaces", "Filter.1.Name": "description", "Filter.1.Value.1": `AWS Lambda VPC ENI-${name}`,
    // One that Lambda could not delete is no longer of this type, and stays until somebody deletes it.
    "Filter.2.Name": "interface-type", "Filter.2.Value.1": "lambda",
  }).catch(unlessKnown(known, ""))))).reduce((count, xml) => count + (xml.match(/<networkInterfaceId>/g)?.length ?? 0), 0);

/**
 * Waits until Lambda has deleted its network interfaces. Lambda deletes them with the permissions of the role,
 * so a role deleted earlier leaves them in the VPC.
 */
async function interfacesGone(aws: Aws, name: string, regions: { region: string; known: boolean }[], { everyMs = 15_000, forMs = 30 * 60_000 } = {}) {
  const until = Date.now() + forMs;
  const left = async (told: boolean): Promise<void> => {
    if (!await interfaces(aws, name, regions)) return;
    if (!told) console.error(`Waiting for AWS to delete the network interfaces in the VPC, which takes up to 20 minutes. If you stop, run edgeload delete --on lambda again to delete the role ${name}`);
    if (Date.now() >= until) throw new Error(`AWS still has network interfaces in the VPC, so the role ${name} stays. Run edgeload delete --on lambda again later`);
    await new Promise((resolve) => setTimeout(resolve, everyMs));
    return left(true);
  };
  await left(false);
}

/** A region that is only in the config may be one that the account does not use, where AWS refuses every call. */
const unlessKnown = <T>(known: boolean, fallback: T) => (error: unknown) => {
  if (known || !(error instanceof AwsError)) throw error;
  return fallback;
};

/** Deletes the functions and the role that this folder has deployed. Returns their name. */
export async function undeployLambda(aws: Aws, { dir, settings, settings: { lambda } }: Project, regions: AwsRegion[], waiting?: { everyMs?: number; forMs?: number }) {
  const { functions: state, account, name = settings.name } = await readState(dir);
  const now = await accountOf(aws);
  if (account !== undefined && account !== now) throw new Error(`This folder has deployed ${name} to the AWS account ${account}, and your credentials are of ${now}. Use the credentials of that account`);
  const all = [...new Set([...Object.keys(state), ...regions])].map((region) => ({ region, known: Object.hasOwn(state, region) }));
  await Promise.all(all.map(({ region, known }) =>
    aws.lambda(region, "DELETE", functionPath(name)).catch(unless("ResourceNotFoundException")).catch(unlessKnown(known, undefined))));
  // A role of the config is not edgeload's to delete.
  if (!lambda?.role) {
    const inVpc = await aws.query("iam", { Action: "GetRolePolicy", RoleName: name, PolicyName: VPC_ACCESS.PolicyName }).catch(unless("NoSuchEntity"));
    if (inVpc) await interfacesGone(aws, name, all, waiting);
    await aws.query("iam", { Action: "DeleteRolePolicy", RoleName: name, PolicyName: VPC_ACCESS.PolicyName }).catch(unless("NoSuchEntity"));
    await aws.query("iam", { Action: "DetachRolePolicy", RoleName: name, PolicyArn: VPC_POLICY }).catch(unless("NoSuchEntity"));
    await aws.query("iam", { Action: "DeleteRole", RoleName: name }).catch(unless("NoSuchEntity"));
  }
  await saveState(dir, { functions: {} });
  return name;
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
    throw new Rejected(`This test needs ${needed} functions at the same time in ${region}, but your account allows ${free}. Lower --rate or --concurrency, or ask AWS for a higher quota of concurrent executions`);
  }
}

/** Sends the requests from the functions that are deployed. This computer starts them and adds up their results. */
export const lambda = (aws: Aws, { dir, config, settings }: Project): Sender => async (request) => {
  const { options: given } = optionsFor(config, request);
  const { regions: places, stages, concurrency, maxRate, durationMs, timeoutMs, ratePerRunner } = validate(given);
  const regions = awsRegions(places);
  const options = { ...given, regions };
  const { name } = settings;
  if (concurrency !== undefined && concurrency < regions.length) throw new Rejected(`Invalid concurrency: expected at least ${regions.length}, one for each region`);
  const runners = Math.max(1, Math.ceil(concurrency === undefined ? maxRate / regions.length / ratePerRunner : concurrency / regions.length / MAX_IN_FLIGHT));
  const values = { ...readSecrets(settings), ...request.values };
  const { functions: deployed } = await readState(dir);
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
      stages: share(stages, regions.length * runners),
      phase: (runner * regions.length + place) / (regions.length * runners),
      ...(concurrency !== undefined && { concurrency: portion(concurrency, regions.length * runners, runner * regions.length + place) }),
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
      endpoints: endpoints(all), stages: stagesOf(all, stageTexts(options)),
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
      if (limit !== undefined && attempts(current.total) >= MIN_REQUESTS && errorRate(current.total) > limit) {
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
