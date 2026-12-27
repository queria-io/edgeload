import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const pages = ["website/docs/(guides)/sharing.mdx", "website/docs/ja/(guides)/sharing.mdx"].map((path) => readFileSync(path, "utf8"));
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
