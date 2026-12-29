import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { table } from "../../src/config";
import type { RunRecord } from "../../src/cli/record";
import { checkReports, html, page, writeReports } from "../../src/cli/reports";
import { checkSend, parseDestination, sendTo } from "../../src/cli/send";

const run = (scenario: string, more = {}) => ({ name: "shop", scenario, result: "ok", ...more }) as RunRecord;
const runs = [run("items"), run("a|b <i>")];
const report = (all: RunRecord[]) => `# ${all[0]?.name}\n\n${table(all, { Scenario: ({ scenario }) => scenario, Result: ({ result }) => result })}`;

let dir = "";
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "edgeload-reports-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

it("makes a Markdown table and keeps a cell on its line", () => {
  expect(table([{ a: "x|y\nz", b: undefined }], { A: ({ a }) => a, B: ({ b }) => b })).toBe("| A | B |\n| --- | --- |\n| x\\|y z |  |");
});

it("turns the Markdown of a report into HTML", () => {
  expect(html("# Title\n\nA **bold** `code` [link](https://example.com/) <b>\nsecond line\n\n- one\n- two\n\n```js\nconst a = 1 < 2;\n\nb();\n```")).toBe([
    "<h1>Title</h1>",
    '<p>A <strong>bold</strong> <code>code</code> <a href="https://example.com/">link</a> &#60;b&#62;<br>\nsecond line</p>',
    "<ul>\n<li>one</li>\n<li>two</li>\n</ul>",
    "<pre><code>const a = 1 &#60; 2;\n\nb();</code></pre>",
  ].join("\n"));
  expect(html(report(runs))).toContain("<thead><tr><th>Scenario</th><th>Result</th></tr></thead>\n<tbody>\n<tr><td>items</td><td>ok</td></tr>\n<tr><td>a|b &#60;i&#62;</td><td>ok</td></tr>");
});

it("fills a template, and keeps a report that is HTML", () => {
  const filled = page("<title>{{title}}</title>{{content}}<script>const runs = {{runs}}</script>", "<p>mine</p>", runs);
  expect(filled).toContain("<title>shop</title><p>mine</p><script>const runs = [{");
  // The scenario cannot end the script element.
  expect(filled).toContain("a|b \\u003ci>");
});

it("writes the reports of the config beside the report", async () => {
  await writeFile(join(dir, "template.html"), "<main>{{content}}</main>");
  const paths = await writeReports({ "report-ja.md": report, "report.html": report, "own.html": { content: report, template: "template.html" } }, dir, dir, runs);
  expect(paths).toEqual(["report-ja.md", "report.html", "own.html"].map((name) => join(dir, name)));
  expect(await readFile(join(dir, "report-ja.md"), "utf8")).toBe("# shop\n\n| Scenario | Result |\n| --- | --- |\n| items | ok |\n| a\\|b <i> | ok |\n");
  expect(await readFile(join(dir, "report.html"), "utf8")).toMatch(/^<!doctype html>.+<title>shop<\/title>.+<h1>shop<\/h1>\n<table>/s);
  expect(await readFile(join(dir, "own.html"), "utf8")).toMatch(/^<main><h1>shop<\/h1>/);
});

it("rejects reports that are not a file name with a function", () => {
  expect(() => checkReports({ "report-ja.md": report, "a.html": { content: report, template: "t.html" } })).not.toThrow();
  for (const wrong of [{ "../x.md": report }, { "report.md": report }, { "runs.jsonl": report }, { name: report }, { "a.md": "text" }, { "a.html": { content: report } }]) {
    expect(() => checkReports(wrong)).toThrow(/Expected reports\./);
  }
});

it("sends to a function of the config", async () => {
  const got: unknown[] = [];
  const config = { sheets: (shown: RunRecord[], more: object) => { got.push(shown, more); }, broken: () => { throw new Error("no access"); } };
  expect(() => checkSend(config)).not.toThrow();
  expect(() => checkSend({ Sheets: () => undefined })).toThrow("Unknown send.Sheets");
  expect(() => checkSend({ sheets: {} })).toThrow("Unknown send.sheets");
  expect(parseDestination("sheets")).toBe("sheets");
  expect(await (await sendTo(["sheets"], config, {}))(runs.slice(1), runs, ["cart: not run"])).toEqual([]);
  expect(got).toEqual([runs.slice(1), { all: runs, missing: ["cart: not run"] }]);
  // Without a name, to every destination of the config.
  expect(await (await sendTo([""], config, {}))(runs, runs)).toEqual(["Could not send the results to broken: no access"]);
  expect(got).toHaveLength(4);
  await expect(sendTo(["other"], config, {})).rejects.toThrow("send.other of your config is not a function");
});
