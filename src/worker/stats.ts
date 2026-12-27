import type { EndpointStatus } from "../protocol";
import { byTime, histogram, merge, summarize } from "./histogram";

/** More endpoints than this are counted together, so that a different path in each request does not fill the memory. */
const MAX_ENDPOINTS = 50;
const OTHERS = "other endpoints";

const endpoint = () => ({ requests: 0, errors: {} as Record<string, number>, latency: histogram() });

export type Endpoint = ReturnType<typeof endpoint>;

export function stats() {
  return { endpoints: {} as Record<string, Endpoint>, requests: 0, iterations: 0, droppedIterations: 0, restarts: 0, errors: {} as Record<string, number>, latency: histogram() };
}

export type Stats = ReturnType<typeof stats>;

export function endpointOf({ endpoints }: Stats, name: string) {
  const key = Object.hasOwn(endpoints, name) || Object.keys(endpoints).length < MAX_ENDPOINTS ? name : OTHERS;
  return endpoints[key] ??= endpoint();
}

export function error(s: Pick<Stats, "errors">, kind: string, count = 1) {
  s.errors[kind] = (s.errors[kind] ?? 0) + count;
}

function addRequests(target: Endpoint, s: Endpoint) {
  target.requests += s.requests;
  for (const [kind, count] of Object.entries(s.errors)) error(target, kind, count);
  merge(target.latency, s.latency);
}

export function add(target: Stats, s: Stats) {
  addRequests(target, s);
  for (const [name, one] of Object.entries(s.endpoints)) addRequests(endpointOf(target, name), one);
  target.iterations += s.iterations;
  target.droppedIterations += s.droppedIterations;
  target.restarts += s.restarts;
}

export const endpoints = (s: Stats): EndpointStatus[] =>
  Object.entries(s.endpoints).map(([name, { requests, errors, latency }]) => ({ name, requests, errors, latencyMs: summarize(latency) }));

export function totals({ latency, endpoints: _, ...s }: Stats, elapsedMs: number) {
  return { ...s, achievedRps: elapsedMs > 0 ? s.requests * 1000 / elapsedMs : 0, latencyMs: summarize(latency), responses: byTime(latency) };
}
