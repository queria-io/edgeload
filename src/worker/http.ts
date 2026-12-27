import type { Values } from "../config";
import type { Http, HttpInit } from "../protocol";
import { version } from "../../package.json";
import { record } from "./histogram";
import type { Slots } from "./slots";
import { endpointOf, error, type Stats } from "./stats";

export interface Client {
  slots: Slots;
  /** Hostnames that may be requested. */
  allowed: Set<string>;
  timeoutMs: number;
  /** Aborted when the run stops. */
  run: AbortSignal;
  /** Reads the bodies that the scenario left. Without it, Node.js would open a new connection for every request. */
  drain?: boolean;
  /** Secrets and what `setup` returned. The names of the endpoints are saved, so they leave these out. */
  values?: Values;
}

/** Shorter values, such as "v2", would also match other parts of a path. */
const MIN_SECRET = 8;

/** The texts in a value, which can be nested, such as `{ login: { token } }`. */
function* texts(value: unknown): Generator<string> {
  if (typeof value === "string") yield value;
  else if (typeof value === "object" && value !== null) for (const inner of Object.values(value)) yield* texts(inner);
}

const decode = (text: string) => text.replace(/(%[0-9a-f]{2})+/gi, (part) => {
  try { return decodeURIComponent(part); } catch { return part; }
});

/** Matches a value with any of its characters percent-encoded: a URL encodes only some of them. */
const anyEncoding = (value: string) => new RegExp(Array.from(value, (char) => {
  const encoded = Array.from(new TextEncoder().encode(char), (byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
  return `(?:${char.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}|${encoded}|${encoded.toUpperCase()})`;
}).join(""), "g");

/** Puts the name of a value in its place, such as `/bot{API_KEY}/send`. */
function hide(text: string, values: Values) {
  const decoded = decode(text);
  const found: { key: string; value: string }[] = [];
  for (const [key, all] of Object.entries(values)) {
    for (const value of texts(all)) {
      if (value.length >= MIN_SECRET && (text.includes(value) || decoded.includes(value))) found.push({ key, value });
    }
  }
  return found.sort((a, b) => b.value.length - a.value.length)
    .reduce((hidden, { key, value }) => hidden.replace(anyEncoding(value), () => `{${key}}`), text);
}

/** Numbers, UUIDs and long hexadecimal IDs in a path, which would make an endpoint of every item. */
const ID = /^(\d+|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=.*\d)[0-9a-f]{16,})$/i;

const endpointName = (method: string, { host, pathname }: URL, several: boolean, values: Values) =>
  `${method.toUpperCase()} ${several ? host : ""}${hide(pathname, values).split("/").map((part) => ID.test(part) ? "{id}" : part).join("/")}`;

export function client(s: Stats, { slots, allowed, timeoutMs, run, drain = false, values = {} }: Client) {
  const bodies = new Set<ReadableStream>();
  const iteration = new AbortController();
  const active = AbortSignal.any([run, iteration.signal]);
  const request: Http["request"] = async (method, input, { name, check, ...init }: HttpInit = {}) => {
    active.throwIfAborted();
    let url: URL | undefined;
    try { url = new URL(input); } catch { /* Invalid URLs also fail the target check. */ }
    if (!url || !["http:", "https:"].includes(url.protocol) || !allowed.has(url.hostname)) {
      s.requests++;
      error(s, "host_not_allowed");
      return Response.error();
    }

    const headers = new Headers(init.headers);
    const slot = slots.take();
    if (slot) await slot;
    headers.set("User-Agent", `edgeload/${version}`);
    const endpoint = endpointOf(s, name === undefined ? endpointName(method, url, allowed.size > 1, values) : hide(name, values));
    const both = [s, endpoint];
    const fail = (kind: string) => { for (const one of both) error(one, kind); };
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any(init.signal ? [active, timeout, init.signal] : [active, timeout]);
    const start = performance.now();
    try {
      const res = await fetch(url, { ...init, method, headers, signal, redirect: "manual" });
      if (active.aborted) {
        if (res.body) cancel(res.body);
        return Response.error();
      }
      const ms = performance.now() - start;
      for (const one of both) {
        one.requests++;
        record(one.latency, ms);
      }
      if (res.status >= 500) fail("status_5xx");
      else if (res.status >= 400) fail("status_4xx");
      else if (check) {
        const copy = res.clone();
        const right = await Promise.resolve(copy).then(check).catch(() => false);
        if (copy.body) bodies.add(copy.body);
        if (!right && !active.aborted) fail(timeout.aborted ? "timeout" : "check_failed");
      }
      if (res.body) bodies.add(res.body);
      return res;
    } catch {
      if (!active.aborted) {
        for (const one of both) one.requests++;
        fail(timeout.aborted ? "timeout" : "network");
      }
      return Response.error();
    } finally {
      slots.release();
    }
  };

  const http: Http = {
    get: (url, init) => request("GET", url, init),
    post: (url, body, init) => request("POST", url, { ...init, body }),
    request,
  };
  return {
    http,
    async close() {
      if (drain) await Promise.allSettled([...bodies].filter((body) => !body.locked).map((body) => body.pipeTo(new WritableStream())));
      iteration.abort();
      for (const body of bodies) cancel(body);
    },
  };
}

function cancel(body: ReadableStream) {
  if (!body.locked) void body.cancel().catch(() => undefined);
}
