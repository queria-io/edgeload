import { criteria, errorRate } from "../outcome";
import type { LatencySummary } from "../protocol";
import { EARLIER, earlierRuns, endpointsOf, lastBatches, type RunRecord } from "./record";

/** Text from the user stays on one line and in its cell. */
export const plain = (value: string) => value.replace(/\s+/g, " ").replace(/[\\|<>\[\]*_`#]/g, "\\$&");
const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
const table = (head: string[], rows: string[][]) => [row(head), row(head.map(() => "---")), ...rows.map(row)].join("\n");

export const integer = (value: number) => Math.round(value).toLocaleString("en-US");
export const ms = (value: number | null | undefined) => value == null ? "–" : value < 10 ? value.toFixed(1) : integer(value);
export const percent = (value: number) => `${(100 * value).toFixed(2)}%`;
/** The lowest and the highest value, such as "343–489". */
function range(values: number[], text: (value: number) => string) {
  if (!values.length) return "–";
  const [low, high] = [text(Math.min(...values)), text(Math.max(...values))];
  return low === high ? low : `${low}–${high}`;
}
const p95s = (runs: RunRecord[]) => runs.flatMap(({ latencyMs }) => latencyMs ? [latencyMs.p95] : []);
const time = (at: string) => at.slice(0, 16).replace("T", " ");
const isLocal = ({ regions }: RunRecord) => regions.every(({ region }) => region === "local");
const sentFrom = (run: RunRecord) => isLocal(run) ? "one computer" : run.regions.map(({ region }) => region).join(", ");
const count = ({ errors }: Pick<RunRecord, "errors">) => Object.values(errors).reduce((sum, n) => sum + n, 0);
const labelsOf = ({ labels }: RunRecord) => Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(", ");

const COLUMNS = ["max", "mean", "p50", "p75", "p90", "p95", "p99"] as const satisfies (keyof LatencySummary)[];

export function headline(run: RunRecord, earlier: RunRecord[]) {
  if (run.result !== "ok") return `${run.result}${run.reason ? `: ${run.reason}` : ""}`;
  if (!run.latencyMs) return "No request got a response";
  const now = `p95 is ${ms(run.latencyMs.p95)} ms`;
  const values = p95s(earlier);
  return values.length ? `${now} (earlier ${values.length > 1 ? "runs" : "run"}: ${range(values, ms)} ms)` : now;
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
  const endpoints = endpointsOf(run);
  const byEndpoint = table(["Endpoint", "Requests", ...COLUMNS.map((key) => `${key} (ms)`), "Errors"], endpoints.map((one) => [
    plain(one.name), integer(one.requests), ...COLUMNS.map((key) => ms(one.latencyMs?.[key])), integer(count(one)),
  ]));
  const stages = table(["Stage", "Load", "Requests", ...COLUMNS.map((key) => `${key} (ms)`), "Errors"], (run.stages ?? []).map((stage, index) => [
    String(index + 1), stage.load, integer(stage.requests), ...COLUMNS.map((key) => ms(stage.latencyMs?.[key])), percent(errorRate(stage)),
  ]));
  const course = table(["Seconds", "p50 (ms)", "p95 (ms)", "Requests per second"], run.series.map((point) => [
    String(Math.round(point.elapsedMs / 1000)), ms(point.p50), ms(point.p95), point.rps.toFixed(1),
  ]));
  return [`### ${plain(run.scenario)}`, facts.map((fact) => `- ${fact}`).join("\n"), ...(isLocal(run) ? [] : [regions]), ...(endpoints.length ? [byEndpoint] : []), ...(run.stages?.length ? [stages] : []), ...(run.series.length ? [course] : [])];
}

const title = ({ name }: RunRecord) => `# Load test of ${plain(name)}`;
const explain = (latest: RunRecord[]) => [
  `"Earlier" is the lowest and the highest value of the last runs, up to ${EARLIER}, of the same scenario with the same load and regions.`,
  ...(latest.some(isLocal) ? ["The response times include the network of the computer that sent the requests."] : []),
].join(" ");

const tables = (shown: RunRecord[], latest: RunRecord[]) => [
  "## Runs",
  "Response times are in milliseconds. The oldest run is first.",
  runsTable(shown),
  "## Details of the latest test",
  ...latest.flatMap(details),
];

/** The report of a test. `shown` are the runs in it; the earlier runs of each come from all `runs`. Both are oldest first. */
export function markdown(shown: RunRecord[], runs: RunRecord[]) {
  const latest = lastBatches(shown, 1);
  const [first] = latest;
  if (!first) return "";
  return [
    title(first),
    `Latest test: ${time(first.startedAt)} UTC${first.note ? `, ${plain(first.note)}` : ""}`,
    table(["Scenario", "Result", "p95 (ms)", "Earlier", "Errors", "Earlier"], latest.map((run) => {
      const earlier = earlierRuns(run, runs);
      return [
        plain(run.scenario), plain(headline(run, earlier)), ms(run.latencyMs?.p95), range(p95s(earlier), ms),
        percent(run.errorRate), range(earlier.map(({ errorRate }) => errorRate), percent),
      ];
    })),
    explain(latest),
    ...tables(shown, latest),
  ].join("\n\n");
}

/** Cuts at the end of a line. */
const shorten = (text: string, limit: number) => text.length <= limit ? text
  : `${text.slice(0, text.lastIndexOf("\n", limit))}\n\nThe rest is left out because the report is too long for a comment.`;

/** The result of the latest test in a few lines, with everything else folded. `facts` are lines above the table. */
export function comment(shown: RunRecord[], runs: RunRecord[], facts: string[], limit: number) {
  const latest = lastBatches(shown, 1);
  const [first] = latest;
  if (!first) return "";
  const compared = latest.map((run) => ({ run, earlier: earlierRuns(run, runs) }));
  const any = compared.some(({ earlier }) => earlier.length);
  const summary = [
    title(first).replace("#", "###"),
    ...(first.note ? [plain(first.note)] : []),
    ...facts,
    table(["Scenario", "Result", "p95 (ms)", ...(any ? ["Earlier"] : []), "Errors", "Requests"], compared.map(({ run, earlier }) => [
      plain(run.scenario), run.result === "ok" ? "✅ ok" : `❌ ${plain(run.result + (run.reason ? `: ${run.reason}` : ""))}`,
      ms(run.latencyMs?.p95), ...(any ? [range(p95s(earlier), ms)] : []), percent(run.errorRate), integer(run.requests),
    ])),
    ...(any ? [explain(latest)] : []),
  ].join("\n\n");
  const start = "\n\n<details>\n<summary>Details</summary>\n\n";
  const end = "\n\n</details>";
  const top = shorten(summary, limit);
  // A little less than the limit, for the sentence about what is left out.
  const rest = limit - top.length - start.length - end.length - 200;
  return rest > 1_000 ? `${top}${start}${shorten(tables(shown, latest).join("\n\n"), rest)}${end}` : top;
}
