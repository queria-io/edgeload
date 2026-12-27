import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { aws, awsCredentials, signed } from "../../src/cli/aws";
import { awsRegions, deployLambda, lambda, undeployLambda } from "../../src/cli/lambda";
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
    functions.set(region, { handler: await load(body.Code), variables: body.Environment.Variables });
    return Response.json({}, { status: 201 });
  }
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
  else if (request.method === "PUT") found.variables = body.Environment.Variables;
  return Response.json({ State: "Active", LastUpdateStatus: "Successful" });
}

/** Two zones for one domain, of which only the first is public. */
const zones = (pathname: string) => pathname.endsWith("/hostedzonesbyname")
  ? ["A", "B"].map((id) => `<HostedZone><Id>/hostedzone/${id}</Id><Name>shop.test.</Name><Config><PrivateZone>${id === "B"}</PrivateZone></Config></HostedZone>`).join("")
  : `<NameServer>ns-1.aws${pathname.at(-1)}.test</NameServer><NameServer>ns-2.aws${pathname.at(-1)}.test</NameServer>`;

let publicServers: string[];
let published = true;
let role = false;
async function fakeAws(request: Request): Promise<Response> {
  const { hostname, pathname } = new URL(request.url);
  const region = /^lambda\.(.+)\.amazonaws\.com$/.exec(hostname)?.[1];
  if (region) {
    calls.push(`${request.method} ${region} ${pathname.split("/").at(-1)}`);
    return fakeLambda(request, region);
  }
  if (hostname === "sts.amazonaws.com") return new Response("<Account>123456789012</Account>");
  if (hostname === "iam.amazonaws.com") {
    const action = new URLSearchParams(await request.text()).get("Action") ?? "";
    if (action === "ListAccountAliases") return new Response("<AccountAliases><member>example</member></AccountAliases>");
    calls.push(action);
    if (action === "GetRole" && !role) return new Response("<Code>NoSuchEntity</Code>", { status: 404 });
    role = action !== "DeleteRole";
    return new Response("<Arn>arn:aws:iam::123456789012:role/edgeload-shop</Arn>");
  }
  if (hostname === "route53.amazonaws.com") return new Response(zones(pathname));
  if (hostname === "cloudflare-dns.com") return Response.json({ Status: 0, Answer: publicServers.map((data) => ({ type: 2, data })) });
  if (pathname.startsWith("/.well-known/") && published) return new Response(await readFile(join(dir, ".edgeload/verify-token"), "utf8"));
  return target(request);
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "edgeload-lambda-"));
  functions = new Map();
  calls = [];
  role = false;
  published = true;
  publicServers = [];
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
  await expect(deployLambda(api, opened, ["eu-west-1"], false)).rejects.toThrow("Nothing was created");
  await undeployLambda(api, opened, []);
  expect(functions.size).toBe(0);
  expect(role).toBe(false);
}, 30_000);

it("accepts a domain in Route 53 only if the public DNS uses its zone", async () => {
  published = false;
  const opened = await project(`{ url: "https://shop.test/", rate: 1, duration: "1s" }`);
  for (const servers of [[], ["ns-1.awsA.test.", "ns.other.test."], ["ns-1.awsB.test."]]) {
    publicServers = servers;
    await expect(deployLambda(api, opened, regions, true)).rejects.toThrow("If the domain is in Route 53");
  }
  publicServers = ["ns-2.awsA.test.", "ns-1.awsA.test."];
  await deployLambda(api, opened, regions, true);
  expect(functions.size).toBe(2);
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
