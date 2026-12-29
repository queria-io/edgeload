import type { EndpointStatus, StageStatus } from "../protocol";
import { byTime, histogram, merge, summarize, type Histogram } from "./histogram";

/** More endpoints than this are counted together, so that a different path in each request does not fill the memory. */
const MAX_ENDPOINTS = 50;
const OTHERS = "other endpoints";

const endpoint = () => ({ requests: 0, errors: {} as Record<string, number>, latency: histogram() });

export type Endpoint = ReturnType<typeof endpoint>;

export function stats() {
  return { endpoints: {} as Record<string, Endpoint>, stages: [] as Endpoint[], requests: 0, iterations: 0, droppedIterations: 0, restarts: 0, errors: {} as Record<string, number>, latency: histogram() };
}

export type Stats = ReturnType<typeof stats>;

export function endpointOf({ endpoints }: Stats, name: string) {
  const key = Object.hasOwn(endpoints, name) || Object.keys(endpoints).length < MAX_ENDPOINTS ? name : OTHERS;
  return endpoints[key] ??= endpoint();
}

/** The requests of the iterations that started in stage `index`. */
export function stageOf({ stages }: Stats, index: number) {
  while (stages.length <= index) stages.push(endpoint());
  return stages[index] ?? endpoint();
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
  s.stages.forEach((one, index) => addRequests(stageOf(target, index), one));
  target.iterations += s.iterations;
  target.droppedIterations += s.droppedIterations;
  target.restarts += s.restarts;
}

export const endpoints = (s: Stats): EndpointStatus[] =>
  Object.entries(s.endpoints).map(([name, { requests, errors, latency }]) => ({ name, requests, errors, latencyMs: summarize(latency) }));

/** One entry for each of `loads`, the stages of the run as text. None for a run of one stage. */
export const stages = (s: Stats, loads: string[]): StageStatus[] => loads.length < 2 ? [] : loads.map((load, index) => {
  const { requests, errors, latency } = s.stages[index] ?? endpoint();
  return { load, requests, errors, latencyMs: summarize(latency) };
});

export function totals({ latency, endpoints: _, stages: __, ...s }: Stats, elapsedMs: number) {
  return { ...s, achievedRps: elapsedMs > 0 ? s.requests * 1000 / elapsedMs : 0, latencyMs: summarize(latency), responses: byTime(latency) };
}

/** JSON has no typed arrays and no Infinity. */
type WireHistogram = Omit<Histogram, "buckets" | "min"> & { buckets: number[]; min: number | null };
type WireEndpoint = Omit<Endpoint, "latency"> & { latency: WireHistogram };
export type Wire = Omit<Stats, "latency" | "endpoints" | "stages"> & { latency: WireHistogram; endpoints: Record<string, WireEndpoint>; stages?: WireEndpoint[] };

const toLatency = (latency: Histogram): WireHistogram => ({ ...latency, buckets: [...latency.buckets], min: latency.count ? latency.min : null });
const fromLatency = (latency: WireHistogram): Histogram => ({ ...latency, buckets: Uint32Array.from(latency.buckets), min: latency.min ?? Infinity });

const mapValues = <T, U>(values: Record<string, T>, map: (value: T) => U) =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, map(value)]));

export const toWire = ({ latency, endpoints, stages, ...rest }: Stats): Wire => ({
  ...rest, latency: toLatency(latency), endpoints: mapValues(endpoints, (one) => ({ ...one, latency: toLatency(one.latency) })),
  stages: stages.map((one) => ({ ...one, latency: toLatency(one.latency) })),
});

export const fromWire = ({ latency, endpoints, stages = [], ...rest }: Wire): Stats => ({
  ...rest, latency: fromLatency(latency), endpoints: mapValues(endpoints, (one) => ({ ...one, latency: fromLatency(one.latency) })),
  stages: stages.map((one) => ({ ...one, latency: fromLatency(one.latency) })),
});
