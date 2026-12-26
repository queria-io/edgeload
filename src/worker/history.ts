import { DurableObject } from "cloudflare:workers";
import type { RunStatus, WorkerVars } from "../protocol";

/** Response times and throughput between two moments of a run. */
export interface Point {
  /** End of the interval, from the start of the run. */
  elapsedMs: number;
  rps: number;
  p50: number | null;
  p95: number | null;
}

/** A finished run, as the result page shows it. */
export interface Result {
  /** What was tested. Runs with the same title are listed together. */
  title: string;
  note: string;
  status: RunStatus;
  series: Point[];
}

const MAX_RESULTS = 1_000;
const LISTED = 100;

const settings = ({ status: { options, regions } }: Result) =>
  JSON.stringify([options.rate, options.duration, regions.map(({ region }) => region)]);

/** Keeps the results of the finished runs. One for the whole Worker. */
export class History extends DurableObject<WorkerVars> {
  #sql = this.ctx.storage.sql;

  constructor(ctx: DurableObjectState, env: WorkerVars) {
    super(ctx, env);
    this.#sql.exec("CREATE TABLE IF NOT EXISTS results (id TEXT PRIMARY KEY, title TEXT NOT NULL, started_at INTEGER NOT NULL, result TEXT NOT NULL)");
    this.#sql.exec("CREATE INDEX IF NOT EXISTS results_by_title ON results (title, started_at)");
  }

  add(result: Result) {
    const { id, startedAt } = result.status;
    this.#sql.exec("INSERT OR REPLACE INTO results VALUES (?, ?, ?, ?)", id, result.title, startedAt, JSON.stringify(result));
    this.#sql.exec("DELETE FROM results WHERE id NOT IN (SELECT id FROM results ORDER BY started_at DESC LIMIT ?)", MAX_RESULTS);
  }

  /** The run, the one before it with the same settings, and the latest runs of the same test, newest first. */
  page(id: string) {
    const result = this.#read("SELECT result FROM results WHERE id = ?", id)[0];
    if (!result) return null;
    const { title, status: { startedAt } } = result;
    const earlier = this.#read("SELECT result FROM results WHERE title = ? AND started_at < ? ORDER BY started_at DESC LIMIT ?", title, startedAt, LISTED);
    return {
      result,
      previous: earlier.find((other) => settings(other) === settings(result)) ?? null,
      runs: this.#read("SELECT result FROM results WHERE title = ? ORDER BY started_at DESC LIMIT ?", title, LISTED),
    };
  }

  #read(query: string, ...values: (string | number)[]): Result[] {
    return this.#sql.exec<{ result: string }>(query, ...values).toArray().map(({ result }) => JSON.parse(result));
  }
}
