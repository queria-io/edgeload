import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const pages = ["website/docs/(reading)/sharing.mdx", "website/docs/ja/(reading)/sharing.mdx"].map((path) => readFileSync(path, "utf8"));
const example = (page: string, pattern: RegExp) => pattern.exec(page)?.[1] ?? "";

const run = (scenario: string, p95: number, more = {}) => JSON.stringify({
  name: "api", scenario, note: "<b>", load: "10/s for 30s", startedAt: "2026-01-01T00:00:00.000Z", result: "ok", errorRate: 0, latencyMs: { p95 }, ...more,
});
const input = [run("items", 480), run("items", 212.4), run("search", 803, { result: "failed", errorRate: 0.29 })].join("\n");

it.each(pages)("runs the HTML example of the docs", (page) => {
  const script = example(page, /```js title="report.mjs"\n(.+?)\n```/s);
  const html = execFileSync(process.execPath, ["--input-type=module", "-e", script], { input, encoding: "utf8" });
  expect(html).toContain("<td>480 ms<td>212 ms");
  expect(html).toContain('<tr class="failed">');
  expect(html).not.toContain("<b>");
});

it.each(pages)("runs the Japanese report of the docs", (page) => {
  const script = example(page, /```js title="report-ja.mjs"\n(.+?)\n```/s);
  const lines = [run("items", 212.4, { requests: 300 }), run("cart", 0, { requests: 5, result: "failed", errorRate: 1, latencyMs: null })].join("\n");
  const report = execFileSync(process.execPath, ["--input-type=module", "-e", script], { input: lines, encoding: "utf8" });
  expect(report).toMatch(/^# api の負荷試験\n/);
  expect(report).toContain("| 2026/01/01 9:00 | items | 10/s for 30s | ✅ 合格 | 212 | 0.00% | 300 |\n| 2026/01/01 9:00 | cart | 10/s for 30s | ❌ 不合格 | - | 100.00% | 5 |");
});

it("imports what the configs in the docs use", () => {
  const configs = globSync("website/docs/**/*.mdx").flatMap((path) =>
    [...readFileSync(path, "utf8").matchAll(/```ts title="edgeload.config.ts"\n(.+?)\n```/gs)].map(([, code]) => ({ path, code })));
  expect(configs.length).toBeGreaterThan(0);
  expect(configs.filter(({ code }) => !code?.startsWith("import {"))).toEqual([]);
});
