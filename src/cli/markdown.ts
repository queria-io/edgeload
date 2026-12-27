import { criteria } from "../outcome";
import type { LatencySummary } from "../protocol";
import { lastBatches, previousRun, type RunRecord } from "./record";

/** Text from the user stays on one line and in its cell. */
const plain = (value: string) => value.replace(/\s+/g, " ").replace(/[\\|<>\[\]*_`#]/g, "\\$&");
const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
const table = (head: string[], rows: string[][]) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

const integer = (value: number) => Math.round(value).toLocaleString("en-US");
const ms = (value: number | null | undefined) => value == null ? "–" : value < 10 ? value.toFixed(1) : integer(value);
const percent = (value: number) => `${(100 * value).toFixed(2)}%`;
const time = (at: string) => at.slice(0, 16).replace("T", " ");
const isLocal = ({ regions }: RunRecord) => regions.every(({ region }) => region === "local");
const sentFrom = (run: RunRecord) => isLocal(run) ? "one computer" : run.regions.map(({ region }) => region).join(", ");
const count = ({ errors }: Pick<RunRecord, "errors">) => Object.values(errors).reduce((sum, n) => sum + n, 0);
const labelsOf = ({ labels }: RunRecord) => Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(", ");

const COLUMNS = ["max", "mean", "p50", "p75", "p90", "p95", "p99"] as const satisfies (keyof LatencySummary)[];

function headline(run: RunRecord, previous?: RunRecord) {
  if (run.result !== "ok") return `${run.result}${run.reason ? `: ${run.reason}` : ""}`;
  if (!run.latencyMs) return "No request got a response";
  const now = `p95 is ${ms(run.latencyMs.p95)} ms`;
  if (!previous?.latencyMs) return now;
  const change = Math.round(run.latencyMs.p95 - previous.latencyMs.p95);
  return change ? `${now}, ${integer(Math.abs(change))} ms ${change < 0 ? "faster" : "slower"} than before` : `${now}, the same as before`;
}

const runsTable = (runs: RunRecord[]) => table(
  ["Started (UTC)", "Scenario", "Note", "Labels", "Load", "From", "Criteria", ...COLUMNS, "Errors", "< 800 ms", "800–1200 ms", "≥ 1200 ms", "Requests", "Result"],
  runs.map((run) => [
    time(run.startedAt), plain(run.scenario), plain(run.note), plain(labelsOf(run)), run.load, sentFrom(run), criteria(run.options),
    ...COLUMNS.map((key) => ms(run.latencyMs?.[key])), percent(run.errorRate),
    ...[run.responses.under800ms, run.responses.from800To1200ms, run.responses.from1200ms, run.requests].map(integer), run.result,
  ]),
);

function details(run: RunRecord) {
  const errors = Object.entries(run.errors).map(([kind, count]) => `${kind} ${integer(count)}`).join(", ");
  const facts = [
    `Time: ${run.startedAt} to ${run.endedAt}`,
    `Requests: ${integer(run.requests)}, ${run.achievedRps.toFixed(1)} per second`,
    ...(errors ? [`Errors: ${errors}`] : []),
    ...(run.droppedIterations ? [`Skipped: ${integer(run.droppedIterations)} iterations, because ${isLocal(run) ? "the computer was" : "the runners were"} busy or late. The load was lower than set`] : []),
    ...(run.restarts ? [`Runners restarted ${run.restarts} times. Each time, the results of up to 2 seconds are missing`] : []),
  ];
  const regions = table(["Region", "Requests", ...COLUMNS.map((key) => `${key} (ms)`), "Errors"], run.regions.map((region) => [
    region.region, integer(region.requests), ...COLUMNS.map((key) => ms(region.latencyMs?.[key])),
    integer(count(region)),
  ]));
  // Runs of earlier versions have no endpoints.
  const { endpoints = [] } = run as Partial<RunRecord>;
  const byEndpoint = table(["Endpoint", "Requests", ...COLUMNS.map((key) => `${key} (ms)`), "Errors"], endpoints.map((one) => [
    plain(one.name), integer(one.requests), ...COLUMNS.map((key) => ms(one.latencyMs?.[key])), integer(count(one)),
  ]));
  const course = table(["Seconds", "p50 (ms)", "p95 (ms)", "Requests per second"], run.series.map((point) => [
    String(Math.round(point.elapsedMs / 1000)), ms(point.p50), ms(point.p95), point.rps.toFixed(1),
  ]));
  return [`### ${plain(run.scenario)}`, facts.map((fact) => `- ${fact}`).join("\n"), ...(isLocal(run) ? [] : [regions]), ...(endpoints.length > 1 ? [byEndpoint] : []), ...(run.series.length ? [course] : [])];
}

/** The report of a test. `shown` are the runs in it; the previous run of each comes from all `runs`. Both are oldest first. */
export function markdown(shown: RunRecord[], runs: RunRecord[]) {
  const latest = lastBatches(shown, 1);
  const [first] = latest;
  if (!first) return "";
  return [
    `# Load test of ${plain(first.name)}`,
    `Latest test: ${time(first.startedAt)} UTC${first.note ? `, ${plain(first.note)}` : ""}`,
    table(["Scenario", "Result", "p95 (ms)", "Before", "Errors", "Before"], latest.map((run) => {
      const previous = previousRun(run, runs);
      return [
        plain(run.scenario), plain(headline(run, previous)), ms(run.latencyMs?.p95), ms(previous?.latencyMs?.p95),
        percent(run.errorRate), previous ? percent(previous.errorRate) : "–",
      ];
    })),
    "\"Before\" is the previous run of the same scenario with the same load and regions.",
    "## Runs",
    "Response times are in milliseconds. The oldest run is first.",
    runsTable(shown),
    "## Details of the latest test",
    ...latest.flatMap(details),
  ].join("\n\n");
}
