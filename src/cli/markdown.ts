import { criteria, failure, outcome } from "../outcome";
import type { Result } from "./result";
import { loadText } from "../worker/options";
import { errorRate, headline, integer, isLocal, ms, percent, sentFrom, time, type Compared, type FileOf, type Page } from "./page";

type Cell = string | number;

/** Text from the user stays on one line and in its cell. */
const plain = (value: Cell) => String(value).replace(/\s+/g, " ").replace(/[\\|<>\[\]*_`#]/g, "\\$&");
const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
const table = (head: string[], rows: string[][]) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");
const latency = ({ status: { total } }: Result, key: "p50" | "p95" | "p99" | "max") => total.latencyMs ? ms(total.latencyMs[key]) : "–";
const settings = ({ status }: Result) => `${loadText(status.options)} from ${sentFrom(status)}`;

function comparison({ result, previous }: Compared) {
  const line = (name: string, value: (run: Result) => string) => [name, value(result), ...(previous ? [value(previous)] : [])];
  return table(["", "This run", ...(previous ? ["Previous run"] : [])], [
    ...(["p50", "p95", "p99", "max"] as const).map((key) => line(`${key} (ms)`, (run) => latency(run, key))),
    line("Errors", (run) => percent(errorRate(run))),
    line("Requests", (run) => integer(run.status.total.requests)),
    line("Requests per second", (run) => run.status.total.achievedRps.toFixed(1)),
    line("Iterations skipped", (run) => integer(run.status.total.droppedIterations)),
  ]);
}

/** The result page for AI: the same facts in the same order every time. */
export function markdown(page: Page, file: FileOf) {
  const { result, runs } = page;
  const { title, note, sequence, series, status } = result;
  const { id, total, regions, startedAt } = status;
  const errors = Object.entries(total.errors).map(([kind, count]) => `${kind} ${integer(count)}`).join(", ");
  return `# Load test of ${plain(title)}

${plain(headline(page))}.

- Result: ${outcome(status)}${failure(status) ? ` (${failure(status)})` : ""}
- Criteria: ${criteria(status) || "none set"}
- Started: ${time(startedAt)}
- Load: ${settings(result)}
${note ? `- Note: ${plain(note)}\n` : ""}${errors ? `- Errors: ${errors}\n` : ""}- Raw data: ${file(id)}.json
${sequence ? `- All scenarios of this command: ${file(sequence)}.md\n` : ""}
${comparison(page)}

The previous run is the latest earlier one with the same scenario, rate, duration and regions.${total.droppedIterations ? `\n\nSome iterations were skipped because ${isLocal(status) ? "the computer was" : "the runners were"} busy, so the target got less load than set.${isLocal(status) ? "" : " A lower `ratePerRunner` adds runners."}` : ""}${total.restarts ? `\n\nRunners restarted ${total.restarts} times. Each time, the results of up to 2 seconds are missing.` : ""}

## Regions

${table(["Region", "Requests", "p50 (ms)", "p95 (ms)", "p99 (ms)", "Errors"], regions.map((region) => [
    region.region, integer(region.requests), ...(["p50", "p95", "p99"] as const).map((key) => region.latencyMs ? ms(region.latencyMs[key]) : "–"),
    integer(Object.values(region.errors).reduce((sum, count) => sum + count, 0)),
  ]))}

## During the test

${table(["Seconds", "p50 (ms)", "p95 (ms)", "Requests per second"], series.map((point) => [
    String(Math.round(point.elapsedMs / 1000)), point.p50 === null ? "–" : ms(point.p50), point.p95 === null ? "–" : ms(point.p95), point.rps.toFixed(1),
  ]))}

## Runs of this test

${table(["Started", "Note", "Load", "p95 (ms)", "Errors", "Details"], runs.slice(0, 20).map((run) => [
    time(run.status.startedAt), plain(run.note), settings(run), latency(run, "p95"), percent(errorRate(run)), run.status.id === id ? "this run" : `${file(run.status.id)}.md`,
  ]))}
`;
}

export function sequenceMarkdown(runs: Compared[], file: FileOf) {
  const passed = runs.filter(({ result }) => outcome(result.status) === "ok").length;
  return `# Load test of ${runs.length} scenarios

${passed} of ${runs.length} scenarios ended without a failure. They ran one after another, in this order.

${table(["Scenario", "Result", "Load", "p95 (ms)", "Previous p95 (ms)", "Errors", "Details"], runs.map(({ result, previous }) => [
    plain(result.title), outcome(result.status), settings(result), latency(result, "p95"), previous ? latency(previous, "p95") : "–",
    percent(errorRate(result)), `${file(result.status.id)}.md`,
  ]))}
`;
}
