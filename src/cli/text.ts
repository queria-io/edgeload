import { errorRate } from "../outcome";
import { headline } from "./markdown";
import { batchId, earlierRuns, type RunRecord } from "./record";
import { align, results } from "./screen";

const time = (at: string) => `${at.slice(0, 16).replace("T", " ")} UTC`;
const p = (run: RunRecord, key: "p50" | "p95") => run.latencyMs ? Math.round(run.latencyMs[key]).toLocaleString("en-US") : "-";

/** One line for each run. */
const summary = (shown: RunRecord[]) => {
  const lines = align([
    ["id", "scenario", "load", "result", "requests", "req/s", "p50", "p95", "errors"],
    ...shown.map((run) => [
      batchId(run.batch), run.scenario, run.load, run.result, run.requests.toLocaleString("en-US"), run.achievedRps.toFixed(1),
      p(run, "p50"), p(run, "p95"), `${(100 * errorRate(run)).toFixed(2)}%`,
    ]),
  ], 4);
  // After the numbers, as a note can be long.
  const width = Math.max(...lines.map((line) => line.length));
  const notes = ["note", ...shown.map(({ note }) => note)];
  return shown.some(({ note }) => note) ? lines.map((line, i) => `${line.padEnd(width)}  ${notes[i]}`.trimEnd()) : lines;
};

/** The tables of one run, as at the end of the test. */
const details = (run: RunRecord, runs: RunRecord[]) => [
  [batchId(run.batch), run.scenario, run.load, time(run.startedAt)].join("  "),
  ...(run.note ? [`Note: ${run.note}`] : []),
  ...(Object.keys(run.labels).length ? [`Labels: ${Object.entries(run.labels).map(([key, value]) => `${key}=${value}`).join(" ")}`] : []),
  "",
  ...results({ total: run, regions: run.regions, endpoints: run.endpoints ?? [], stages: run.stages ?? [], distribution: run.distribution ?? [] }),
  "",
  headline(run, earlierRuns(run, runs)),
].join("\n");

/** The runs `shown` for a terminal. One command has the details of each run, several have one line for each run. */
export function text(shown: RunRecord[], runs: RunRecord[]) {
  const one = new Set(shown.map(({ batch }) => batch)).size === 1;
  return [
    ...(shown.length > 1 ? [[...summary(shown), "(response times in ms)"].join("\n")] : []),
    ...(one ? shown.map((run) => details(run, runs)) : []),
  ].join("\n\n");
}
