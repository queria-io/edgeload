import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTexts, reportData, textOf } from "../../src/cli/template";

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

const customPages = ["", "ja/"].map((language) => readFileSync(`website/docs/${language}(guides)/custom-reports.mdx`, "utf8"));
const records = [run("items", 480, { startedAt: "2026-01-01T00:00:00.000Z", batch: "1" }), run("items", 212.4, { startedAt: "2026-01-02T00:00:00.000Z", batch: "2" })]
  .map((line) => ({ ...JSON.parse(line), regions: [] }));

async function withReport(code: string, check: (load: () => ReturnType<typeof loadTexts>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "edgeload-report-"));
  try {
    await writeFile(join(dir, "report.ts"), code);
    await check(() => loadTexts("./report.ts", join(dir, "edgeload.config.ts")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it.each(customPages)("runs the custom report of the docs", (page) => withReport(example(page, /```ts title="report.ts"\n(.+?)\n```/s), async (load) => {
  const texts = await load();
  const data = reportData(records, records, [{ title: "cart", result: "not run" }]);
  const [report, comment, slack] = await Promise.all((["report", "comment", "slack"] as const).map((kind) => textOf(texts, kind, data, () => "")));
  expect(report).toMatch(/^# api .+\n\n\| .+\n\| --- .+\n\| items \| ✅ .+ \| 212 ms \| 480 ms \| 0\.00% \|\n\| cart \| ❌ .+ \| - \| - \| - \|$/);
  expect(comment).toBe(`##${report}`);
  expect(slack).toMatch(/^\*api .+\*\n✅ items: p95 212 ms\n❌ cart: /);
}));

it("uses the default text when a custom one fails", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const data = reportData(records, records);
  await withReport('import { hostname } from "node:os"; export default { report: () => { throw new Error(typeof hostname()); }, slack: () => 1 };', async (load) => {
    const texts = await load();
    expect(await textOf(texts, "report", data, () => "ours")).toBe("ours");
    expect(await textOf(texts, "slack", data, () => "ours")).toBe("ours");
    expect(await textOf(texts, "comment", data, () => "ours")).toBe("ours");
  });
  expect(error.mock.calls.flat()).toEqual([expect.stringMatching(/report in your report file, .*: string$/), expect.stringContaining("return a string")]);
  error.mockRestore();
  await withReport("export default { reprot: () => '' };", async (load) => { await expect(load()).rejects.toThrow("Expected ./report.ts to export functions named report, comment, slack"); });
  await expect(loadTexts("./missing.ts", "/tmp/edgeload.config.ts")).rejects.toThrow("Could not read report ./missing.ts");
});
