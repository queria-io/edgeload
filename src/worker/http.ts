import type { Http } from "../protocol";
import { version } from "../../package.json";
import { record } from "./histogram";
import type { Slots } from "./slots";
import { error, type Stats } from "./stats";

export interface Client {
  slots: Slots;
  /** Hostnames that may be requested. */
  allowed: Set<string>;
  timeoutMs: number;
  /** Aborted when the run stops. */
  run: AbortSignal;
  /** Reads the bodies that the scenario left. Without it, Node.js would open a new connection for every request. */
  drain?: boolean;
}

export function client(s: Stats, { slots, allowed, timeoutMs, run, drain = false }: Client) {
  const bodies = new Set<ReadableStream>();
  const iteration = new AbortController();
  const active = AbortSignal.any([run, iteration.signal]);
  const request: Http["request"] = async (method, input, init) => {
    active.throwIfAborted();
    let url: URL | undefined;
    try { url = new URL(input); } catch { /* Invalid URLs also fail the target check. */ }
    if (!url || !["http:", "https:"].includes(url.protocol) || !allowed.has(url.hostname)) {
      s.requests++;
      error(s, "host_not_allowed");
      return Response.error();
    }

    const headers = new Headers(init?.headers);
    const slot = slots.take();
    if (slot) await slot;
    headers.set("User-Agent", `edgeload/${version}`);
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any(init?.signal ? [active, timeout, init.signal] : [active, timeout]);
    const start = performance.now();
    try {
      const res = await fetch(url, { ...init, method, headers, signal, redirect: "manual" });
      if (active.aborted) {
        if (res.body) cancel(res.body);
        return Response.error();
      }
      s.requests++;
      record(s.latency, performance.now() - start);
      if (res.status >= 500) error(s, "status_5xx");
      else if (res.status >= 400) error(s, "status_4xx");
      if (res.body) bodies.add(res.body);
      return res;
    } catch {
      if (!active.aborted) {
        s.requests++;
        error(s, timeout.aborted ? "timeout" : "network");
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
