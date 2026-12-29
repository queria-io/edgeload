import type { Scenario } from "../config";
import type { AwsRegion, Hint, Options, Overrides, Region, Stage } from "../protocol";

export const HINTS: readonly Hint[] = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];
const DEFAULT_REGIONS: Hint[] = ["wnam", "weur", "apac"];
const MAX_RATE_PER_RUNNER = 200;

export const isHint = (region: string): region is Hint => HINTS.some((hint) => hint === region);
export const isAws = (region: string): region is AwsRegion => /^[a-z]{2}(-[a-z]+)+-\d+$/.test(region);

export function milliseconds(value: string) {
  const [, amount, unit] = typeof value === "string" ? /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value) ?? [] : [];
  const ms = Number(amount) * (unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error("Expected a positive duration such as 2m or 250ms");
  return ms;
}

const stagesOf = (options: Options): Stage[] => options.stages ?? (options.concurrency === undefined ? [{ rate: options.rate, rampTo: options.rampTo, duration: options.duration }] : []);

/** The load of each stage, such as "10/s to 200/s over 30s". None with `concurrency`. */
export const stageTexts = (options: Options) => stagesOf(options).map(({ rate, rampTo, duration }) =>
  rampTo === undefined ? `${rate}/s for ${duration}` : `${rate}/s to ${rampTo}/s over ${duration}`);

/** Such as "10/s to 200/s over 30s, then 200/s for 2m", or "50 at a time for 30s". */
export const loadText = (options: Options) =>
  options.concurrency !== undefined ? `${options.concurrency} at a time for ${options.duration}` : stageTexts(options).join(", then ");

function override(options: Options, { rate, rampTo, duration, concurrency, ...others }: Overrides): Options {
  if (rate === undefined && rampTo === undefined && duration === undefined && concurrency === undefined) return { ...options, ...others };
  const { stages, rate: oldRate, rampTo: oldRamp, duration: oldDuration, concurrency: oldConcurrency, ...rest } = options;
  if (concurrency !== undefined || (oldConcurrency !== undefined && rate === undefined)) {
    if (rate !== undefined || rampTo !== undefined) throw new Error("Give either --concurrency, or --rate and --ramp-to");
    if (stages && duration === undefined) throw new Error("Give both --concurrency and --duration to replace the stages");
    return { ...rest, ...others, concurrency: concurrency ?? oldConcurrency ?? NaN, duration: duration ?? oldDuration ?? "" };
  }
  if (stages && (rate === undefined || duration === undefined)) throw new Error("Give both --rate and --duration to replace the stages");
  const ramp = rampTo ?? (rate === undefined ? oldRamp : undefined);
  return { ...rest, ...others, ...(ramp !== undefined && { rampTo: ramp }), rate: rate ?? oldRate ?? NaN, duration: duration ?? oldDuration ?? "" };
}

function validatePass({ errorRate, ...latencies }: NonNullable<Options["pass"]>) {
  if (errorRate !== undefined && !(errorRate >= 0 && errorRate <= 1)) throw new Error("Invalid pass.errorRate: expected 0 to 1");
  for (const [name, limit] of Object.entries(latencies)) {
    if (!["p50", "p75", "p90", "p95", "p99", "max"].includes(name)) throw new Error(`Unknown pass.${name}`);
    milliseconds(limit);
  }
}

export function validate(options: Options) {
  const { pass, abortOnErrorRate, regions = DEFAULT_REGIONS, ratePerRunner = MAX_RATE_PER_RUNNER } = options;
  if (options.stages !== undefined && (!Array.isArray(options.stages) || !options.stages.length)) throw new Error("Invalid stages");
  if (options.stages && (options.rate !== undefined || options.rampTo !== undefined || options.duration !== undefined)) {
    throw new Error("Expected either stages, or rate and duration");
  }
  const { concurrency } = options;
  if (concurrency !== undefined) {
    if (options.stages || options.rate !== undefined || options.rampTo !== undefined) throw new Error("Expected either concurrency, or rate or stages");
    if (!Number.isSafeInteger(concurrency) || concurrency <= 0) throw new Error("Invalid concurrency: expected a positive integer");
  }
  const stages = stagesOf(options).map(({ rate, rampTo, duration }) => {
    const highest = Math.max(rate, rampTo ?? 0);
    if (!Number.isFinite(rate) || rate < 0 || !(highest > 0 && highest <= Number.MAX_SAFE_INTEGER)) throw new Error("Invalid rate");
    if (rampTo !== undefined && !(Number.isFinite(rampTo) && rampTo >= 0)) throw new Error("Invalid rampTo");
    return { rate, ...(rampTo !== undefined && { rampTo }), durationMs: milliseconds(duration) };
  });
  if (pass) validatePass(pass);
  if (!Number.isFinite(ratePerRunner) || ratePerRunner <= 0 || ratePerRunner > MAX_RATE_PER_RUNNER) {
    throw new Error(`Invalid ratePerRunner: expected more than 0 and at most ${MAX_RATE_PER_RUNNER}`);
  }
  if (!Array.isArray(regions) || !regions.length || regions.some(r => !isHint(r) && !isAws(r)) ||
      new Set(regions).size !== regions.length) throw new Error("Invalid regions");
  if (abortOnErrorRate !== undefined &&
      (!Number.isFinite(abortOnErrorRate) || abortOnErrorRate < 0 || abortOnErrorRate > 1)) {
    throw new Error("Invalid abortOnErrorRate");
  }
  const durationMs = concurrency === undefined ? stages.reduce((sum, stage) => sum + stage.durationMs, 0) : milliseconds(options.duration);
  const timeoutMs = milliseconds(options.timeout === undefined ? "30s" : options.timeout);
  if (!Number.isSafeInteger(Date.now() + durationMs) || timeoutMs > 2_147_483_647) throw new Error("Duration or timeout is too large");
  return { stages, concurrency, maxRate: Math.max(0, ...stages.map(({ rate, rampTo = 0 }) => Math.max(rate, rampTo))), regions, durationMs, timeoutMs, ratePerRunner };
}

/** What a run uses: the options of the scenario with the flags of the CLI. */
export function runOptions({ url: _url, headers: _headers, check: _check, run: _run, labels: _labels, ...defaults }: Scenario, overrides: Overrides = {}): Options {
  const options = override(defaults, overrides);
  validate(options);
  return options;
}
