import { styleText } from "node:util";
import type { RunStatus, Totals } from "../protocol";

const failed = ({ errors }: Totals) => Object.values(errors).reduce((sum, count) => sum + count, 0);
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

function histogram({ distribution }: RunStatus, width = 40) {
  const max = Math.max(...distribution.map(({ count }) => count), 1);
  const rows = distribution.map(({ upToMs, count }) => ({ label: `${milliseconds(upToMs)} ms`, count }));
  const labels = Math.max(...rows.map(({ label }) => label.length), 0);
  const counts = Math.max(...rows.map(({ count }) => integer(count).length), 0);
  return rows.map(({ label, count }) =>
    `  ${label.padStart(labels)}  ${integer(count).padStart(counts)}  ${"■".repeat(count ? Math.max(1, Math.round((count / max) * width)) : 0)}`.trimEnd());
}

const COLUMNS = ["p50", "p90", "p95", "p99", "max"] as const;

function table({ regions, total }: RunStatus) {
  const row = (name: string, totals: Totals) => [
    name, integer(totals.requests), totals.achievedRps.toFixed(1),
    ...COLUMNS.map((key) => totals.latencyMs ? milliseconds(totals.latencyMs[key]) : "-"),
    integer(failed(totals)),
  ];
  const rows = [
    ["region", "requests", "req/s", ...COLUMNS, "errors"],
    ...regions.map((region) => row(region.region, region)),
    ...(regions.length === 1 ? [] : [row("total", total)]),
  ];
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((cells) => cells[i]?.length ?? 0))) ?? [];
  return rows.map((cells) => cells.map((cell, i) => i ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0)).join("  "));
}

/** The part that the live screen and the final summary share. */
export function results(status: RunStatus) {
  const { total } = status;
  const errors = Object.entries(total.errors).sort().map(([kind, count]) => `${kind} ${integer(count)}`).join(", ");
  return [
    ...table(status),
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
    `${integer(total.requests)} requests  ${total.achievedRps.toFixed(1)} req/s  ${(total.requests ? (100 * failed(total)) / total.requests : 0).toFixed(2)}% errors`,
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
