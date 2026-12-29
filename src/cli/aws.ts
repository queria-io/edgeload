import { spawn } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { crc32, deflateRawSync } from "node:zlib";

export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: string }

const LOGIN = "Could not read your AWS credentials. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or log in with the AWS CLI";

/** From the environment, or from the AWS CLI, which knows every way to log in. */
async function readAwsCredentials(): Promise<AwsCredentials> {
  const { AWS_ACCESS_KEY_ID: accessKeyId, AWS_SECRET_ACCESS_KEY: secretAccessKey, AWS_SESSION_TOKEN: sessionToken } = process.env;
  if (accessKeyId && secretAccessKey) return { accessKeyId, secretAccessKey, sessionToken };
  const child = spawn("aws", ["configure", "export-credentials", "--format", "process"], { stdio: ["ignore", "pipe", "inherit"] });
  let text = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
  const [code] = await once(child, "close").catch(() => [1]);
  if (code !== 0) throw new Error(LOGIN);
  const { AccessKeyId, SecretAccessKey, SessionToken, Expiration } = JSON.parse(text);
  return { accessKeyId: AccessKeyId, secretAccessKey: SecretAccessKey, sessionToken: SessionToken, expiration: Expiration };
}

const RENEW_MS = 300_000;
/** How soon to read again when the credentials are still about to expire. */
const RETRY_MS = 30_000;

/** Reads the credentials once, and again shortly before they expire. */
export function awsCredentials(read = readAwsCredentials) {
  let current: Promise<AwsCredentials> | undefined;
  let readAt = 0;
  return async () => {
    const used = current ??= read();
    // A read that failed is not kept, so that the next call reads again.
    const { expiration } = await used.catch((error) => { if (current === used) current = undefined; throw error; });
    if (expiration && Date.parse(expiration) - Date.now() < RENEW_MS && Date.now() - readAt >= RETRY_MS) {
      readAt = Date.now();
      // Until they expire, the credentials at hand still work.
      current = read().catch(() => used);
    }
    return current ?? used;
  };
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const hmac = (key: string | Buffer, value: string) => createHmac("sha256", key).update(value).digest();

export interface Call { service: string; region: string; method: string; url: string; body?: string; headers?: Record<string, string> }

/** The headers of a request with AWS Signature Version 4. */
export function signed({ service, region, method, url, body = "", headers = {} }: Call, { accessKeyId, secretAccessKey, sessionToken }: AwsCredentials, date = new Date()) {
  const { host, pathname, searchParams } = new URL(url);
  const time = date.toISOString().replace(/[-:]|\.\d+/g, "");
  const day = time.slice(0, 8);
  const all: Record<string, string> = {
    ...headers, host, "x-amz-date": time, ...(sessionToken && { "x-amz-security-token": sessionToken }),
  };
  const names = Object.keys(all).sort();
  searchParams.sort();
  const request = [method, pathname, searchParams.toString(), ...names.map((name) => `${name}:${all[name]}`), "", names.join(";"), sha256(body)].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const key = [day, region, service, "aws4_request"].reduce<string | Buffer>(hmac, `AWS4${secretAccessKey}`);
  const signature = hmac(key, ["AWS4-HMAC-SHA256", time, scope, sha256(request)].join("\n")).toString("hex");
  const { host: _, ...rest } = all;
  return { ...rest, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

export class AwsError extends Error {
  constructor(readonly code: string, message: string) { super(`AWS: ${message || code} (${code})`); }
}

export type Aws = ReturnType<typeof aws>;

export function aws(credentials: () => Promise<AwsCredentials>) {
  async function call(request: Call, signal = AbortSignal.timeout(60_000)) {
    const { method, url, body } = request;
    const headers = signed(request, await credentials());
    const response = await fetch(url, { method, body, headers, redirect: "error", signal }).catch((error) => {
      throw new Error(`Could not reach ${new URL(url).hostname}: ${error.cause?.message ?? error.message}`);
    });
    const text = await response.text();
    if (response.ok) return { response, text };
    const xml = (tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(text)?.[1];
    const json = (): { message?: string; Message?: string; Reason?: string } => { try { return JSON.parse(text); } catch { return {}; } };
    const { message, Message, Reason } = json();
    const code = response.headers.get("x-amzn-errortype")?.split(":")[0] ?? xml("Code") ?? `HTTP ${response.status}`;
    throw new AwsError(Reason ?? code, message ?? Message ?? xml("Message") ?? "");
  }

  /** IAM and STS, which take a form and answer in XML. They have one address for all regions. */
  const query = async (service: "iam" | "sts", params: Record<string, string>) => (await call({
    service, region: "us-east-1", method: "POST", url: `https://${service}.amazonaws.com/`,
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body: new URLSearchParams({ Version: service === "iam" ? "2010-05-08" : "2011-06-15", ...params }).toString(),
  })).text;

  /** EC2, which takes the same kind of form at an address for each region. */
  const ec2 = async (region: string, params: Record<string, string>) => (await call({
    service: "ec2", region, method: "POST", url: `https://ec2.${region}.amazonaws.com/`,
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    body: new URLSearchParams({ Version: "2016-11-15", ...params }).toString(),
  })).text;

  const lambda = async (region: string, method: string, path: string, body?: unknown, signal?: AbortSignal) => {
    const { response, text } = await call({
      service: "lambda", region, method, url: `https://lambda.${region}.amazonaws.com${path}`,
      ...(body !== undefined && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    }, signal);
    const result = text ? JSON.parse(text) : undefined;
    if (response.headers.has("x-amz-function-error")) throw new AwsError("FunctionError", `The function in ${region} failed: ${result?.errorMessage ?? text}`);
    return result;
  };

  return { query, ec2, lambda };
}

/** A zip archive with one file. */
export function zip(name: string, content: string) {
  const data = Buffer.from(content);
  const packed = deflateRawSync(data);
  const file = Buffer.from(name);
  // The fields that both headers have, from the version to the length of the name. The date is 1980-01-01.
  const common = Buffer.alloc(26);
  common.writeUInt16LE(20, 0);
  common.writeUInt16LE(8, 4);
  common.writeUInt16LE(0x21, 8);
  common.writeUInt32LE(crc32(data), 10);
  common.writeUInt32LE(packed.length, 14);
  common.writeUInt32LE(data.length, 18);
  common.writeUInt16LE(file.length, 22);
  const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, file, packed]);
  const rest = Buffer.alloc(14);
  // Readable for everyone: the function does not run as the owner.
  rest.writeUInt32LE(0o100644 * 0x10000, 6);
  const central = Buffer.concat([Buffer.from("PK\x01\x02"), Buffer.from([20, 3]), common, rest, file]);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}
