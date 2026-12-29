import { criteria } from "../outcome";
import type { RunRecord } from "./record";

type Cell = string | number | undefined;

const oneDecimal = (value: number | undefined) => value === undefined ? undefined : Number(value.toFixed(1));

/** Other tools read the columns by name, so they are only added, never renamed. */
const columns = (run: RunRecord): Record<string, Cell> => ({
  run_id: run.runId,
  started_at: run.startedAt,
  ended_at: run.endedAt,
  name: run.name,
  scenario: run.scenario,
  note: run.note,
  load: run.load,
  duration_s: oneDecimal(run.elapsedMs / 1000),
  regions: run.regions.map(({ region }) => region).join(" "),
  criteria: criteria(run.options),
  max_ms: oneDecimal(run.latencyMs?.max),
  mean_ms: oneDecimal(run.latencyMs?.mean),
  p50_ms: oneDecimal(run.latencyMs?.p50),
  p75_ms: oneDecimal(run.latencyMs?.p75),
  p90_ms: oneDecimal(run.latencyMs?.p90),
  p95_ms: oneDecimal(run.latencyMs?.p95),
  p99_ms: oneDecimal(run.latencyMs?.p99),
  error_rate: Number(run.errorRate.toFixed(6)),
  under_800_ms: run.responses.under800ms,
  from_800_to_1200_ms: run.responses.from800To1200ms,
  from_1200_ms: run.responses.from1200ms,
  requests: run.requests,
  requests_per_second: oneDecimal(run.achievedRps),
  skipped_iterations: run.droppedIterations,
  result: run.result,
  reason: run.reason,
});

const cell = (value: Cell) => {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

/** One line for each run, below the names of the columns. Each label has a column. */
export function csv(runs: RunRecord[]) {
  const labels = [...new Set(runs.flatMap(({ labels }) => Object.keys(labels)))];
  const rows = runs.map((run) => ({ ...columns(run), ...Object.fromEntries(labels.map((key) => [`label_${key}`, run.labels[key]])) }));
  return [Object.keys(rows[0] ?? {}), ...rows.map((row) => Object.values(row))].map((cells) => cells.map(cell).join(",")).join("\n");
}
