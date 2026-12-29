import { styleText } from "node:util";
import { errorRate as rateOf } from "../outcome";
import type { RunStatus, Totals } from "../protocol";

const errorCount = ({ errors }: Pick<Totals, "errors">) => Object.values(errors).reduce((sum, count) => sum + count, 0);
const errorRate = (totals: Totals) => `${(100 * rateOf(totals)).toFixed(2)}%`;
const integer = (value: number) => Math.round(value).toLocaleString("en-US");
const milliseconds = (value: number) => value < 10 ? value.toFixed(1) : integer(value);
const seconds = (ms: number) => {
  const total = Math.floor(ms / 1000);
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m${total % 60 ? ` ${total % 60}s` : ""}`;
};

export function progressBar(ratio: number, width = 30) {
  const done = Math.round(Math.min(1, Math.max(0, ratio)) * width);
  return "█".repeat(done) + "░".repeat(width - done);
}

const LEVELS = "▁▂▃▄▅▆▇█";

export function sparkline(values: number[]) {
  const max = Math.max(...values, 0);
  return values.map((value) => LEVELS[max ? Math.round((value / max) * (LEVELS.length - 1)) : 0]).join("");
}

function histogram({ distribution }: Pick<RunStatus, "distribution">, width = 40) {
  const max = Math.max(...distribution.map(({ count }) => count), 1);
  const rows = distribution.map(({ upToMs, count }) => ({ label: `${milliseconds(upToMs)} ms`, count }));
  const labels = Math.max(...rows.map(({ label }) => label.length), 0);
  const counts = Math.max(...rows.map(({ count }) => integer(count).length), 0);
  return rows.map(({ label, count }) =>
    `  ${label.padStart(labels)}  ${integer(count).padStart(counts)}  ${"■".repeat(count ? Math.max(1, Math.round((count / max) * width)) : 0)}`.trimEnd());
}

const COLUMNS = ["mean", "p50", "p75", "p90", "p95", "p99", "max"] as const;

/** Lines up the columns, with the numbers to the right. The first `texts` columns are not numbers. */
export function align(rows: string[][], texts = 1) {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((cells) => cells[i]?.length ?? 0))) ?? [];
  return rows.map((cells) => cells.map((cell, i) => i < texts ? cell.padEnd(widths[i] ?? 0) : cell.padStart(widths[i] ?? 0)).join("  ").trimEnd());
}

function table({ regions, total }: Pick<RunStatus, "regions" | "total">) {
  const row = (name: string, totals: Totals) => [
    name, integer(totals.requests), totals.achievedRps.toFixed(1),
    ...COLUMNS.map((key) => totals.latencyMs ? milliseconds(totals.latencyMs[key]) : "-"),
    integer(errorCount(totals)),
  ];
  return align([
    ["region", "requests", "req/s", ...COLUMNS, "errors"],
    ...regions.map((region) => row(region.region, region)),
    ...(regions.length === 1 ? [] : [row("total", total)]),
  ]);
}

/** Only with several endpoints, as the other tables have the numbers of a single one. */
function endpointTable({ endpoints }: Pick<RunStatus, "endpoints">) {
  if (endpoints.length < 2) return [];
  return ["", ...align([
    ["endpoint", "requests", ...COLUMNS, "errors"],
    ...endpoints.map(({ name, requests, latencyMs, errors }) => [
      name, integer(requests), ...COLUMNS.map((key) => latencyMs ? milliseconds(latencyMs[key]) : "-"), integer(errorCount({ errors })),
    ]),
  ])];
}

export interface Ended { title: string; result: string; status?: RunStatus }

/** One line for each scenario of a sequence. */
export const comparison = (runs: Ended[]) => align([
  ["scenario", "result", "requests", "req/s", "p50", "p95", "errors"],
  ...runs.map(({ title, result, status }) => [title, result, ...status ? [
    integer(status.total.requests), status.total.achievedRps.toFixed(1),
    ...(["p50", "p95"] as const).map((key) => status.total.latencyMs ? milliseconds(status.total.latencyMs[key]) : "-"),
    errorRate(status.total),
  ] : ["-", "-", "-", "-", "-"]]),
], 2);

/** Only with several stages. The requests of an iteration count for the stage in which it started. */
function stageTable({ stages }: Pick<RunStatus, "stages">) {
  if (!stages.length) return [];
  return ["", ...align([
    ["stage", "requests", ...COLUMNS, "errors"],
    ...stages.map(({ load, requests, latencyMs, errors }) => [
      load, integer(requests), ...COLUMNS.map((key) => latencyMs ? milliseconds(latencyMs[key]) : "-"), integer(errorCount({ errors })),
    ]),
  ])];
}

export type Measured = Pick<RunStatus, "total" | "regions" | "endpoints" | "stages" | "distribution">;

/** The part that the live screen and the final summary share. */
export function results(status: Measured) {
  const { total } = status;
  const errors = Object.entries(total.errors).sort().map(([kind, count]) => `${kind} ${integer(count)}`).join(", ");
  return [
    ...table(status),
    ...endpointTable(status),
    ...stageTable(status),
    ...(total.latencyMs ? ["(response times in ms)"] : []),
    ...(errors ? ["", `Errors: ${errors}`] : []),
    // Last, so that a short terminal cuts off only this.
    ...(total.latencyMs ? ["", "Response time", ...histogram(status)] : []),
  ];
}

/** The screen while the test runs. `rates` are the requests per second between updates, oldest first. */
export function screen(status: RunStatus, title: string, durationMs: number, rates: number[]) {
  const { elapsedMs, total } = status;
  return [
    title,
    `${progressBar(elapsedMs / durationMs)}  ${seconds(elapsedMs)} / ${seconds(durationMs)}`,
    "",
    `${integer(total.requests)} requests  ${total.achievedRps.toFixed(1)} req/s  ${errorRate(total)} errors`,
    ...(rates.length ? [`req/s  ${sparkline(rates.slice(-40))}`] : []),
    "",
    ...results(status),
  ];
}

export const color = (line: string, stream: NodeJS.WriteStream) =>
  line.replace(/[█■▁-▇]+/g, (bar) => styleText("cyan", bar, { stream }));

/** Draws over the previous frame. */
export function painter(stream: NodeJS.WriteStream) {
  let drawn = 0;
  const clear = () => {
    if (drawn) stream.write(`\x1b[${drawn}A\r\x1b[J`);
    drawn = 0;
  };
  return {
    clear,
    draw(lines: string[]) {
      // A line that wraps, or a frame taller than the terminal, could not be cleared.
      const visible = lines.slice(0, Math.max(1, (stream.rows || 24) - 1)).map((line) => line.slice(0, (stream.columns || 80) - 1));
      clear();
      stream.write(visible.map((line) => `${color(line, stream)}\n`).join(""));
      drawn = visible.length;
    },
  };
}
