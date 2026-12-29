import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { aws, awsCredentials, signed } from "../../src/cli/aws";
import { awsRegions, deployLambda, lambda, undeployLambda, vpcRegions } from "../../src/cli/lambda";
import { openProject } from "../../src/cli/project";
import { readRuns } from "../../src/cli/report";
import { runAll } from "../../src/cli/run";

type Handler = (event: unknown, context: { getRemainingTimeInMillis(): number }) => Promise<unknown>;
interface Fake { handler: Handler; variables: Record<string, string> }

const credentials = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
let dir = "";
let functions: Map<string, Fake>;
let calls: string[];
let target: (request: Request) => Response | Promise<Response>;
let limit: number;
let invoke: (region: string, count: number) => Response | undefined;
/** What the functions were created or configured with. */
let configured: Record<string, any>[];

const error = (status: number, code: string, message = code) =>
  Response.json({ message }, { status, headers: { "x-amzn-errortype": code } });

/** The part of a zip archive that Lambda needs. */
const unzip = (zip: Buffer) => {
  const start = 30 + zip.readUInt16LE(26);
  return inflateRawSync(zip.subarray(start, start + zip.readUInt32LE(18))).toString();
};

const load = async ({ ZipFile }: { ZipFile: string }): Promise<Handler> =>
  // The fragment makes each upload a module of its own.
  (await import(`data:text/javascript;base64,${Buffer.from(unzip(Buffer.from(ZipFile, "base64"))).toString("base64")}#${calls.length}`)).handler;

async function fakeLambda(request: Request, region: string): Promise<Response> {
  const { pathname } = new URL(request.url);
  const body = request.method === "POST" || request.method === "PUT" ? await request.json() : undefined;
  if (pathname.endsWith("/account-settings")) return Response.json({ AccountLimit: { UnreservedConcurrentExecutions: limit } });
  if (pathname === "/2015-03-31/functions") {
    // A new role is not known everywhere at once.
    if (calls.filter((call) => call === `POST ${region} functions`).length < 2) return error(400, "InvalidParameterValueException", "The role defined for the function cannot be assumed by Lambda.");
    configured.push(body);
    functions.set(region, { handler: await load(body.Code), variables: body.Environment.Variables });
    return Response.json({}, { status: 201 });
  }
  // A region that the account has not turned on.
  if (region === "af-south-1") return error(403, "UnrecognizedClientException");
  const found = functions.get(region);
  if (!found) return error(404, "ResourceNotFoundException");
  if (pathname.endsWith("/invocations")) {
    const refused = invoke(region, calls.filter((call) => call === `POST ${region} invocations`).length);
    if (refused) return refused;
    Object.assign(process.env, found.variables);
    return Response.json(await found.handler(body, { getRemainingTimeInMillis: () => 270_000 }));
  }
  if (request.method === "DELETE") return functions.delete(region), new Response(null, { status: 204 });
  if (pathname.endsWith("/code")) found.handler = await load(body);
  else if (request.method === "PUT") { configured.push(body); found.variables = body.Environment.Variables; }
  return Response.json({ State: "Active", LastUpdateStatus: "Successful" });
}

let role = false;
let account = "123456789012";
let policy = false;
/** How many times EC2 still answers with a network interface of the functions. */
let interfaces = 0;
async function fakeAws(request: Request): Promise<Response> {
  const { hostname, pathname } = new URL(request.url);
  const region = /^lambda\.(.+)\.amazonaws\.com$/.exec(hostname)?.[1];
  if (region) {
    calls.push(`${request.method} ${region} ${pathname.split("/").at(-1)}`);
    return fakeLambda(request, region);
  }
  if (/^ec2\./.test(hostname)) {
    const params = new URLSearchParams(await request.text());
    calls.push(params.get("Action") ?? "");
    if (params.get("Filter.1.Value.1") !== "AWS Lambda VPC ENI-edgeload-shop") return new Response("<networkInterfaceSet/>");
    return new Response(interfaces-- > 0 ? "<networkInterfaceId>eni-0a1</networkInterfaceId>" : "<networkInterfaceSet/>");
  }
  if (hostname === "sts.amazonaws.com") return new Response(`<Account>${account}</Account>`);
  if (hostname === "iam.amazonaws.com") {
    const action = new URLSearchParams(await request.text()).get("Action") ?? "";
    if (action === "ListAccountAliases") return new Response("<AccountAliases><member>example</member></AccountAliases>");
    calls.push(action);
    if (action === "GetRole" && !role) return new Response("<Code>NoSuchEntity</Code>", { status: 404 });
    if (action === "GetRolePolicy" && !policy) return new Response("<Code>NoSuchEntity</Code>", { status: 404 });
    policy = action === "PutRolePolicy" || (policy && action !== "DeleteRolePolicy");
    role = action !== "DeleteRole";
    return new Response("<Arn>arn:aws:iam::123456789012:role/edgeload-shop</Arn>");
  }
  return target(request);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "edgeload-lambda-"));
  functions = new Map();
  calls = [];
  configured = [];
  role = false;
  account = "123456789012";
  policy = false;
  interfaces = 0;
  limit = 1_000;
  invoke = () => undefined;
  target = () => new Response("ok");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
  vi.stubEnv("AWS_ACCESS_KEY_ID", "");
  vi.stubEnv("AWS_PROFILE", "shop");
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => fakeAws(new Request(input, init)));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.ALLOWED_HOSTS;
  delete process.env.DEPLOYED;
  await rm(dir, { recursive: true, force: true });
});

const api = aws(async () => credentials);
const regions = awsRegions(["wnam", "ap-northeast-1", "apac"]);

async function project(scenario: string) {
  const file = join(dir, "edgeload.config.js");
  await writeFile(file, `export default { name: "shop", hosts: ["shop.test"], secrets: ["KEY"], scenarios: { a: ${scenario} } };`);
  vi.stubEnv("KEY", "s3cret");
  return openProject(file);
}

async function run(scenario: string) {
  const opened = await project(scenario);
  await deployLambda(api, opened, regions, true);
  const code = await runAll(lambda(api, opened), opened, [{ scenario: "a", overrides: { regions } }]);
  return { code, record: (await readRuns(dir, "shop")).at(-1)! };
}

const printed = () => vi.mocked(console.error).mock.calls.flat().join("\n");

it("signs requests as in the documentation of AWS", () => {
  const { authorization } = signed({
    service: "iam", region: "us-east-1", method: "GET", url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
  }, credentials, new Date("2015-08-30T12:36:00Z"));
  expect(authorization).toMatch(/Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
});

it("reads credentials again before they expire", async () => {
  const read = vi.fn(async () => ({ ...credentials, expiration: new Date(Date.now() + 60_000).toISOString() }));
  const get = awsCredentials(read);
  await get();
  expect(read).toHaveBeenCalledTimes(2);
  // Not again at once, while the new ones are also about to expire.
  await get();
  expect(read).toHaveBeenCalledTimes(2);
});

it("reads credentials again after a read that failed", async () => {
  const read = vi.fn(async () => credentials).mockRejectedValueOnce(new Error("no login"));
  const get = awsCredentials(read);
  await expect(get()).rejects.toThrow("no login");
  expect(await get()).toBe(credentials);
});

it("creates the functions, sends every request once and deletes everything", async () => {
  const seen: (string | null)[] = [];
  target = (request) => { seen.push(request.headers.get("authorization")); return new Response("ok"); };
  const { code, record } = await run(`{ rate: 21, duration: "7s", run: (http, { KEY }) => http.get("https://shop.test/", { headers: { Authorization: KEY } }) }`);
  expect(code).toBe(0);
  expect(record).toMatchObject({
    result: "ok", elapsedMs: 7_000, iterations: 147, requests: 147, droppedIterations: 0, errors: {},
    regions: [{ region: "us-west-2", runners: 1 }, { region: "ap-northeast-1", runners: 1 }],
  });
  expect(record.endpoints).toMatchObject([{ name: "GET /", requests: 147, errors: {}, latencyMs: { p95: expect.any(Number) } }]);
  expect(record.regions.map(({ requests }) => requests).sort()).toEqual([73, 74]);
  expect(record.series.map(({ elapsedMs }) => elapsedMs)).toEqual([5_000, 7_000]);
  expect(new Set(seen)).toEqual(new Set(["s3cret"]));
  expect(JSON.stringify([...functions.values()])).not.toContain("s3cret");
  expect(printed()).toContain("Account:   123456789012 (example, profile shop)");

  const opened = await project(`{ url: "https://shop.test/", rate: 1, duration: "1s" }`);
  await deployLambda(api, opened, regions, false);
  expect(calls).toContain("PUT us-west-2 code");
  calls = [];
  await deployLambda(api, opened, regions, false);
  expect(calls).toEqual([]);
  // edgeload deploy uploads again: the functions may differ from what this computer knows.
  await deployLambda(api, opened, regions, false, true);
  expect(calls).toContain("PUT us-west-2 code");
  await expect(deployLambda(api, opened, ["eu-west-1"], false)).rejects.toThrow("Nothing was created");

  // What this folder has deployed is not left behind under another name or in another account.
  const file = join(dir, "edgeload.config.js");
  await writeFile(file, `export default { name: "other", scenarios: { a: { url: "https://shop.test/", rate: 1, duration: "1s" } } };`);
  const renamed = await openProject(file);
  await expect(deployLambda(api, renamed, regions, true)).rejects.toThrow("This folder has deployed edgeload-shop, and the config now names edgeload-other");
  account = "999999999999";
  await expect(deployLambda(api, opened, regions, true)).rejects.toThrow("to the AWS account 123456789012, and your credentials are of 999999999999");
  await expect(undeployLambda(api, opened, [])).rejects.toThrow("Use the credentials of that account");
  expect(functions.size).toBe(2);
  account = "123456789012";
  // A region that is only in the config, and that the account does not use, does not stop the delete.
  expect(await undeployLambda(api, renamed, ["af-south-1"])).toBe("edgeload-shop");
  expect(functions.size).toBe(0);
  expect(role).toBe(false);
}, 30_000);

it("keeps a number of iterations going at a time with concurrency", async () => {
  let open = 0;
  let most = 0;
  target = async () => {
    most = Math.max(most, ++open);
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    open--;
    return new Response("ok");
  };
  const { code, record } = await run(`{ url: "https://shop.test/", concurrency: 5, duration: "6s" }`);
  expect(code).toBe(0);
  expect(record).toMatchObject({ result: "ok", load: "5 at a time for 6s", droppedIterations: 0, errors: {}, regions: [{ runners: 1 }, { runners: 1 }] });
  // 5 at a time, each for 0.05 seconds, are 100 a second.
  expect(record.requests).toBeGreaterThan(400);
  expect(record.requests).toBeLessThanOrEqual(600);
  // Where two parts of the test meet, the last requests of one are open with the first of the next.
  expect(most).toBeGreaterThanOrEqual(5);
  expect(most).toBeLessThanOrEqual(10);
  await expect(run(`{ url: "https://shop.test/", concurrency: 1, duration: "1s" }`)).rejects.toThrow("expected at least 2, one for each region");
}, 30_000);

it("stops soon after Ctrl+C and keeps the result", async () => {
  setTimeout(() => process.emit("SIGINT", "SIGINT"), 6_500);
  const { code, record } = await run(`{ url: "https://shop.test/", rate: 10, duration: "10m" }`);
  expect(code).toBe(1);
  expect(record).toMatchObject({ result: "stopped" });
  expect(record.elapsedMs).toBeLessThanOrEqual(10_000);
  expect(record.requests).toBe(record.elapsedMs / 100);
}, 30_000);

it("ends when AWS refuses more functions, and says so before the start if it can", async () => {
  invoke = (_, count) => count > 3 ? error(429, "TooManyRequestsException") : undefined;
  const { record } = await run(`{ url: "https://shop.test/", rate: 10, duration: "1m" }`);
  expect(record).toMatchObject({ result: "aborted", reason: "AWS did not allow more functions at the same time" });
  limit = 10;
  await expect(run(`{ url: "https://shop.test/", rate: 4000, duration: "1m" }`)).rejects.toThrow("your account allows 10");
}, 30_000);

const VPC = `{ "ap-northeast-1": { subnets: ["subnet-0a1", "subnet-0b2"], securityGroups: ["sg-0c3"] } }`;

async function vpcProject(lambdaConfig: string) {
  const file = join(dir, "edgeload.config.js");
  await writeFile(file, `export default { name: "shop", lambda: ${lambdaConfig}, scenarios: { a: { url: "http://10.0.0.5/items", rate: 4, duration: "5s" } } };`);
  return openProject(file);
}

it("sends from inside a VPC to a host with a private address", async () => {
  const seen: string[] = [];
  target = (request) => { seen.push(new URL(request.url).host); return new Response("ok"); };
  const opened = await vpcProject(`{ vpc: ${VPC} }`);
  expect(vpcRegions(opened)).toEqual(["ap-northeast-1"]);
  await expect(deployLambda(api, opened, ["us-east-1"], true)).rejects.toThrow("lambda.vpc has no subnets for us-east-1");
  await deployLambda(api, opened, ["ap-northeast-1"], true);
  expect(configured.at(-1)).toMatchObject({ VpcConfig: { SubnetIds: ["subnet-0a1", "subnet-0b2"], SecurityGroupIds: ["sg-0c3"] } });
  expect(calls).toContain("PutRolePolicy");
  expect(calls).not.toContain("AttachRolePolicy");
  expect(printed()).toContain("VPC:       subnet-0a1, subnet-0b2 with sg-0c3 in ap-northeast-1");
  const code = await runAll(lambda(api, opened), opened, [{ scenario: "a", overrides: { regions: ["ap-northeast-1"] } }]);
  expect(code).toBe(0);
  expect(new Set(seen)).toEqual(new Set(["10.0.0.5"]));
  expect((await readRuns(dir, "shop")).at(-1)).toMatchObject({ result: "ok", requests: 20 });

  // Without the VPC in the config, the function leaves it.
  const file = join(dir, "edgeload.config.js");
  await writeFile(file, `export default { name: "shop", scenarios: { a: { url: "https://shop.test/", rate: 4, duration: "5s" } } };`);
  await deployLambda(api, await openProject(file), ["ap-northeast-1"], true);
  expect(configured.at(-1)).toMatchObject({ VpcConfig: { SubnetIds: [], SecurityGroupIds: [] } });
  // The role stays while Lambda still has network interfaces, which it deletes with the permissions of the role.
  interfaces = 1;
  await expect(undeployLambda(api, opened, [], { forMs: 0 })).rejects.toThrow("the role edgeload-shop stays");
  expect(functions.size).toBe(0);
  expect(calls).not.toContain("DeleteRole");
  interfaces = 2;
  await undeployLambda(api, opened, [], { everyMs: 1 });
  expect(calls.slice(-5)).toEqual(["DescribeNetworkInterfaces", "DescribeNetworkInterfaces", "DeleteRolePolicy", "DetachRolePolicy", "DeleteRole"]);
}, 30_000);

it("uses the role of the config and leaves IAM alone", async () => {
  const opened = await vpcProject(`{ role: "arn:aws:iam::123456789012:role/load-test", vpc: ${VPC} }`);
  await deployLambda(api, opened, ["ap-northeast-1"], true);
  expect(configured.at(-1)).toMatchObject({ Role: "arn:aws:iam::123456789012:role/load-test" });
  expect(printed()).toContain("IAM role:  none, the functions use arn:aws:iam::123456789012:role/load-test");
  await undeployLambda(api, opened, []);
  expect(functions.size).toBe(0);
  expect(calls.filter((call) => /Role/.test(call))).toEqual([]);
});

it("rejects a VPC without subnets or security groups", async () => {
  await expect(vpcProject(`{ vpc: { "ap-northeast-1": { subnets: [], securityGroups: ["sg-0c3"] } } }`)).rejects.toThrow("expected ap-northeast-1 to have subnets");
  await expect(vpcProject(`{ vpc: { tokyo: { subnets: ["subnet-0a1"], securityGroups: ["sg-0c3"] } } }`)).rejects.toThrow("tokyo is not an AWS region");
  await expect(vpcProject(`{ role: "load-test" }`)).rejects.toThrow("Expected lambda.role to be the ARN");
});
