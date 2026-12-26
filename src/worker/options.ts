import type { Options, Region } from "../protocol";

const REGIONS: readonly Region[] = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];
const DEFAULT_REGIONS: Region[] = ["wnam", "weur", "apac"];
const MAX_RATE_PER_RUNNER = 50;

function milliseconds(value: string) {
  const [, amount, unit] = typeof value === "string" ? /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value) ?? [] : [];
  const ms = Number(amount) * (unit === "ms" ? 1 : unit === "s" ? 1_000 : unit === "m" ? 60_000 : 3_600_000);
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error("Expected a positive duration such as 2m or 250ms");
  return ms;
}

export function validate(options: Options) {
  const { rate, abortOnErrorRate, regions = DEFAULT_REGIONS, ratePerRunner = MAX_RATE_PER_RUNNER } = options;
  if (!Number.isFinite(rate) || rate <= 0 || rate > Number.MAX_SAFE_INTEGER) throw new Error("Invalid rate");
  if (!Number.isFinite(ratePerRunner) || ratePerRunner <= 0 || ratePerRunner > MAX_RATE_PER_RUNNER) {
    throw new Error(`Invalid ratePerRunner: expected more than 0 and at most ${MAX_RATE_PER_RUNNER}`);
  }
  if (!Array.isArray(regions) || !regions.length || regions.some(r => !REGIONS.includes(r)) ||
      new Set(regions).size !== regions.length) throw new Error("Invalid regions");
  if (abortOnErrorRate !== undefined &&
      (!Number.isFinite(abortOnErrorRate) || abortOnErrorRate < 0 || abortOnErrorRate > 1)) {
    throw new Error("Invalid abortOnErrorRate");
  }
  const durationMs = milliseconds(options.duration);
  const timeoutMs = milliseconds(options.timeout === undefined ? "30s" : options.timeout);
  if (!Number.isSafeInteger(Date.now() + durationMs) || timeoutMs > 2_147_483_647) throw new Error("Duration or timeout is too large");
  return { regions, durationMs, timeoutMs, ratePerRunner };
}
