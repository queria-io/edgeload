import { readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Config } from "../config";
import type { RunRecord } from "./record";

export type Reports = NonNullable<Config["reports"]>;

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** Bold, code and links within a line. */
const inline = (text: string) => escape(text)
  .replace(/`([^`]+)`/g, "<code>$1</code>")
  .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
  .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');

const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));

/** One block of Markdown: a heading, a table, a list, code or a paragraph. */
function block(text: string) {
  const lines = text.split("\n");
  const [first = "", second = ""] = lines;
  const heading = /^(#{1,6}) (.+)$/.exec(first);
  if (heading?.[1] && lines.length === 1) return `<h${heading[1].length}>${inline(heading[2] ?? "")}</h${heading[1].length}>`;
  if (first.startsWith("|") && /^\|[\s:|-]+\|$/.test(second.trim())) {
    const row = (line: string, tag: string) => `<tr>${cells(line).map((cell) => `<${tag}>${inline(cell)}</${tag}>`).join("")}</tr>`;
    return `<table>\n<thead>${row(first, "th")}</thead>\n<tbody>\n${lines.slice(2).map((line) => row(line, "td")).join("\n")}\n</tbody>\n</table>`;
  }
  if (lines.every((line) => /^[-*] /.test(line))) return `<ul>\n${lines.map((line) => `<li>${inline(line.slice(2))}</li>`).join("\n")}\n</ul>`;
  return `<p>${lines.map(inline).join("<br>\n")}</p>`;
}

/** The Markdown that the reports use: headings, tables, lists, code between fences and paragraphs, with a blank line between them. */
export const html = (markdown: string) => markdown.trim().split(/^```.*$/m).flatMap((part, i) => i % 2
  ? [`<pre><code>${escape(part.replace(/^\n|\n$/g, ""))}</code></pre>`]
  : part.split(/\n{2,}/).map((text) => text.trim()).filter(Boolean).map(block)).join("\n");

const TEMPLATE = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{{title}}</title>
<style>
  body { font: 16px/1.6 system-ui, sans-serif; max-width: 72rem; margin: 2rem auto; padding: 0 1rem; color: #1f2937 }
  table { border-collapse: collapse; margin: 1rem 0; display: block; overflow-x: auto }
  th, td { padding: 0.4rem 0.8rem; border-bottom: 1px solid #e5e7eb; text-align: left; white-space: nowrap }
  th { border-bottom-color: #9ca3af }
  code { background: #f3f4f6; padding: 0.1rem 0.3rem; border-radius: 4px }
</style>
</head>
<body>
{{content}}
</body>
</html>
`;

/** Inside a script element, "<" must not end the element. */
const json = (runs: RunRecord[]) => JSON.stringify(runs).replaceAll("<", "\\u003c");

/** Fills the template. A report that is HTML already stays as it is. */
export function page(template: string, content: string, runs: RunRecord[]) {
  const body = content.trimStart().startsWith("<") ? content : html(content);
  const values: Record<string, string> = { content: body, runs: json(runs), title: escape(runs[0]?.name ?? "") };
  return template.replace(/\{\{(content|runs|title)\}\}/g, (_, key: string) => values[key] ?? "");
}

export function checkReports(reports: unknown) {
  if (reports === undefined) return;
  if (typeof reports !== "object" || reports === null) throw new Error("Expected reports to be an object of file names and functions");
  for (const [name, report] of Object.entries(reports)) {
    if (name !== basename(name) || !/^[\w.-]+\.\w+$/.test(name) || ["report.md", "runs.jsonl"].includes(name)) {
      throw new Error(`Expected reports.${name} to be a file name such as report-ja.md, other than report.md and runs.jsonl`);
    }
    const content: unknown = typeof report === "object" && report !== null && "content" in report ? report.content : report;
    if (typeof content !== "function") throw new Error(`Expected reports.${name} to be a function that returns the report`);
    if (typeof report === "object" && report !== null && !("template" in report && typeof report.template === "string")) {
      throw new Error(`Expected reports.${name}.template to be the path of an HTML file`);
    }
  }
}

/** Writes each report beside report.md and returns the paths. `base` is the folder of the config, for the templates. */
export const writeReports = (reports: Reports, folder: string, base: string, runs: RunRecord[]) =>
  Promise.all(Object.entries(reports).map(async ([name, report]) => {
    const { content, template } = typeof report === "function" ? { content: report, template: undefined } : report;
    const text = await content(runs);
    if (typeof text !== "string") throw new Error(`reports.${name} did not return a string`);
    const path = join(folder, name);
    const wrap = template !== undefined || /\.html?$/.test(name);
    await writeFile(path, wrap ? page(template === undefined ? TEMPLATE : await readFile(resolve(base, template), "utf8"), text, runs) : `${text.trimEnd()}\n`);
    return path;
  }));
