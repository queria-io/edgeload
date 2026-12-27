import { byTime, histogram, merge, summarize } from "./histogram";

export function stats() {
  return { requests: 0, iterations: 0, droppedIterations: 0, restarts: 0, errors: {} as Record<string, number>, latency: histogram() };
}

export type Stats = ReturnType<typeof stats>;

export function error(s: Stats, kind: string, count = 1) {
  s.errors[kind] = (s.errors[kind] ?? 0) + count;
}

export function add(target: Stats, s: Stats) {
  target.requests += s.requests;
  target.iterations += s.iterations;
  target.droppedIterations += s.droppedIterations;
  target.restarts += s.restarts;
  for (const [kind, count] of Object.entries(s.errors)) error(target, kind, count);
  merge(target.latency, s.latency);
}

export function totals({ latency, ...s }: Stats, elapsedMs: number) {
  return { ...s, achievedRps: elapsedMs > 0 ? s.requests * 1000 / elapsedMs : 0, latencyMs: summarize(latency), responses: byTime(latency) };
}
