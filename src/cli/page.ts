import { criteria, errorRate as rateOf, failure, outcome } from "../outcome";
import type { Point, RunStatus } from "../protocol";
import { loadText } from "../worker/options";
import type { Result } from "./result";

export interface Compared {
  result: Result;
  /** The latest earlier run with the same settings. */
  previous: Result | null;
}

/** The file name of a run or a sequence, without the extension. */
export type FileOf = (id: string) => string;

export interface Page extends Compared {
  runs: Result[];
}

const REGION_NAMES: Record<string, string> = {
  wnam: "N. America, west", enam: "N. America, east", sam: "S. America", weur: "Europe, west", eeur: "Europe, east",
  apac: "Asia-Pacific", oc: "Oceania", afr: "Africa", me: "Middle East",
};

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const integer = (value: number) => Math.round(value).toLocaleString("en-US");
export const ms = (value: number) => value < 10 ? value.toFixed(1) : integer(value);
export const isLocal = ({ regions }: RunStatus) => regions.every(({ region }) => region === "local");
export const sentFrom = (status: RunStatus) => isLocal(status) ? "one computer" : status.regions.map(({ region }) => region).join(", ");
export const errorRate = ({ status }: Result) => rateOf(status.total);
export const percent = (value: number) => `${(100 * value).toFixed(2)}%`;
/** Such as "Dec 27, 08:40". */
const shortTime = (at: number) => new Date(at).toLocaleString("en-US", { timeZone: "UTC", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export const time = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const STYLE = `
:root{color-scheme:light dark;--bg:light-dark(#fff,#191919);--ink:light-dark(#191919,#efefef);--sub:light-dark(#666,#9c9c9c);--line:light-dark(#e6e6e6,#333);--now:light-dark(#257de0,#338ced);--hi:light-dark(#f47230,#e76624);--old:light-dark(#c4c4c4,#5c5c5c);--good:light-dark(#006c10,#0aac23);--bad:light-dark(#c42d2e,#eb6263);--tint:light-dark(#f1f7fe,#1d2733)}
*{box-sizing:border-box;min-width:0}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;overflow-x:clip}
header,section,footer{max-width:1000px;margin:auto;padding:28px 20px 0}
header p,.sub{color:var(--sub);margin:0;font-size:14px}
h1{font-size:clamp(28px,6vw,44px);line-height:1.1;margin:6px 0 10px;text-wrap:balance}
h2{font-size:19px;margin:0 0 4px}
header .title{overflow-wrap:anywhere;color:var(--ink);font-weight:600;font-size:16px}
.keys{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;background:var(--tint);margin-top:22px;padding:18px 20px;border-radius:10px}
.keys b{display:block;font-size:clamp(20px,5vw,30px);line-height:1.2}.keys span,.keys small{display:block;font-size:13px;color:var(--sub)}
.good{color:var(--good)!important}.bad{color:var(--bad)!important}
.legend{display:flex;flex-wrap:wrap;gap:4px 18px;font-size:14px;color:var(--sub);margin:6px 0}
.legend i{display:inline-block;width:16px;height:3px;vertical-align:middle;margin-right:6px}.legend i.box{height:10px;border-radius:2px}
.now{background:var(--now)}.hi{background:var(--hi)}.old{background:var(--old)}
.plot{position:relative;height:200px;margin:16px 12px 28px 56px;border-bottom:1px solid var(--line)}
.plot svg{position:absolute;width:100%;height:100%;overflow:visible}
.plot path{fill:none;stroke-width:2;stroke-linejoin:round;vector-effect:non-scaling-stroke}
.y,.x{position:absolute;font-size:13px;color:var(--sub)}.y{right:100%;margin-right:8px;transform:translateY(50%);white-space:nowrap}.x{top:100%;transform:translateX(-50%);margin-top:4px}
.grid{position:absolute;width:100%;border-top:1px solid var(--line)}
.hover{position:absolute;top:0;bottom:0}.hover:hover,.hover:focus{border-left:1px solid var(--sub);outline:0}
.hover span{display:none;position:absolute;top:0;left:8px;z-index:1;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:13px;white-space:pre}
.hover.end span{left:auto;right:calc(100% + 8px)}.hover:hover span,.hover:focus span{display:block}
.two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:36px}
.row{display:grid;grid-template-columns:120px minmax(0,1fr);gap:4px 12px;align-items:center;margin-top:14px;font-size:14px}
.bar{display:flex;align-items:center;gap:8px;margin:2px 0}.bar i{height:12px;border-radius:0 4px 4px 0;flex:none}
.dist .row{grid-template-columns:72px minmax(0,1fr);margin-top:6px}.dist .row>span{text-align:right;color:var(--sub)}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px;margin-top:8px}
th{font-weight:500;color:var(--sub)}th,td{text-align:right;padding:10px 8px;border-bottom:1px solid var(--line);white-space:nowrap}
th:first-child,td:first-child,.note{text-align:left}td.note{white-space:normal;min-width:110px;overflow-wrap:anywhere}td.load{white-space:normal;min-width:110px}tr.on{background:var(--tint);font-weight:600}
a{color:var(--now)}
td small{display:block;font-size:12px;color:var(--sub);font-weight:400}
footer{padding-bottom:40px;font-size:13px;color:var(--sub)}
@media(max-width:640px){.two{grid-template-columns:minmax(0,1fr)}.keys{grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

export function headline({ result, previous }: Compared) {
  const { state, reason, total } = result.status;
  if (state !== "done") return `The run was ${state}${reason ? `: ${reason}` : ""}`;
  const failed = failure(result.status);
  if (failed) return failed;
  if (!total.latencyMs) return "No request got a response";
  const now = `p95 is ${ms(total.latencyMs.p95)} ms`;
  const before = previous?.status.total.latencyMs?.p95;
  if (before === undefined) return now;
  const change = Math.round(total.latencyMs.p95) - Math.round(before);
  return change ? `${now}, ${integer(Math.abs(change))} ms ${change < 0 ? "faster" : "slower"} than the previous run` : `${now}, the same as the previous run`;
}

const change = (now: number, before: number | undefined, format: (value: number) => string) => {
  if (before === undefined) return "";
  if (format(now) === format(before)) return "<small>no change</small>";
  return `<small class="${now < before ? "good" : "bad"}">${now < before ? "▼" : "▲"} from ${format(before)}</small>`;
};

function keys({ result, previous }: Page) {
  const { total } = result.status;
  const latency = (key: "p95" | "p99") => {
    const value = total.latencyMs?.[key];
    return `<div><span>${key}</span><b>${value === undefined ? "–" : `${ms(value)} ms`}</b>${value === undefined ? "" : change(value, previous?.status.total.latencyMs?.[key], (v) => `${ms(v)} ms`)}</div>`;
  };
  return `<div class="keys">${latency("p95")}<div><span>Errors</span><b>${percent(errorRate(result))}</b>${change(errorRate(result), previous ? errorRate(previous) : undefined, percent)}</div>${latency("p99")}<div><span>Requests</span><b>${integer(total.requests)}</b><small>${total.achievedRps.toFixed(1)} req/s</small></div></div>`;
}

/** The end of the axis: 1, 2 or 5 times a power of ten, in at most five steps. */
function axis(max: number) {
  const magnitude = 10 ** Math.floor(Math.log10(max / 4 || 1));
  const step = [1, 2, 5, 10].map((n) => n * magnitude).find((n) => n * 5 >= max) ?? max;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}

function timeline({ result, previous }: Page) {
  const { series } = result;
  const last = series.at(-1)?.elapsedMs;
  if (series.length < 2 || !last) return "";
  const before = previous?.series ?? [];
  const values = [...series, ...before].flatMap(({ p95 }) => p95 ?? []);
  const ticks = axis(Math.max(...values, 1));
  const top = ticks.at(-1) ?? 1;
  const x = (point: Point) => Math.min(100, (100 * point.elapsedMs) / last);
  const line = (points: Point[], key: "p50" | "p95", color: string) => {
    const path = points.flatMap((point) => point[key] === null ? [] : `${x(point).toFixed(2)},${(100 - (100 * point[key]) / top).toFixed(2)}`);
    return path.length > 1 ? `<path d="M${path.join("L")}" stroke="var(--${color})"/>` : "";
  };
  const seconds = (value: number) => `${Math.round(value / 1000)}s`;
  const hovers = series.map((point, i) => {
    const text = [seconds(point.elapsedMs), ...(["p50", "p95"] as const).map((key) => `${key} ${point[key] === null ? "–" : `${ms(point[key])} ms`}`), `${point.rps.toFixed(1)} req/s`].join("\n");
    const width = x(point) - (i ? x(series[i - 1] ?? point) : 0);
    return `<div class="hover${x(point) > 50 ? " end" : ""}" tabindex="0" style="left:${(x(point) - width / 2).toFixed(2)}%;width:${width.toFixed(2)}%"><span>${text}</span></div>`;
  }).join("");
  return `<section><h2>Response time during the test</h2>
<div class="legend"><span><i class="now"></i>p50</span><span><i class="hi"></i>p95</span>${before.length > 1 ? '<span><i class="old"></i>p95, previous run</span>' : ""}</div>
<div class="plot">${ticks.map((tick) => `<div class="grid" style="bottom:${(100 * tick) / top}%"></div><span class="y" style="bottom:${(100 * tick) / top}%">${tick} ms</span>`).join("")}
<svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="p50 and p95 during the test">${line(before, "p95", "old")}${line(series, "p95", "hi")}${line(series, "p50", "now")}</svg>
${axis(last / 1000).filter((at) => at * 1000 <= last).map((at) => `<span class="x" style="left:${(100_000 * at) / last}%">${at}s</span>`).join("")}${hovers}</div></section>`;
}

const bar = (value: number, max: number, color: string, label: string) =>
  `<div class="bar"><i class="${color}" style="width:${((75 * value) / (max || 1)).toFixed(1)}%"></i>${label}</div>`;

function regions({ result, previous }: Page) {
  const before = new Map(previous?.status.regions.map(({ region, latencyMs }) => [region, latencyMs?.p95]));
  const rows = result.status.regions.map(({ region, latencyMs }) => ({ region, now: latencyMs?.p95, before: before.get(region) }));
  const max = Math.max(...rows.flatMap((row) => [row.now ?? 0, row.before ?? 0]));
  return `<div><h2>p95 by region</h2>${previous ? '<div class="legend"><span><i class="box now"></i>This run</span><span><i class="box old"></i>Previous run</span></div>' : ""}
${rows.map((row) => `<div class="row"><span>${row.region}<br><span class="sub">${REGION_NAMES[row.region] ?? ""}</span></span><div>${row.now === undefined ? "–" : bar(row.now, max, "now", `${ms(row.now)} ms`)}${row.before === undefined ? "" : bar(row.before, max, "old", `${ms(row.before)} ms`)}</div></div>`).join("")}</div>`;
}

function distribution({ result: { status } }: Page) {
  const max = Math.max(...status.distribution.map(({ count }) => count));
  return `<div class="dist"><h2>Distribution</h2><p class="sub">Requests by response time</p>
${status.distribution.map(({ upToMs, count }) => `<div class="row"><span>${ms(upToMs)} ms</span>${bar(count, max, "now", integer(count))}</div>`).join("")}</div>`;
}

function table({ result, runs }: Page, file: FileOf) {
  const row = (run: Result) => {
    const { id, startedAt, options, total } = run.status;
    const current = id === result.status.id;
    const latency = (["p50", "p99"] as const).map((key) => total.latencyMs ? ms(total.latencyMs[key]) : "–");
    return `<tr${current ? ' class="on"' : ""}><td>${current ? shortTime(startedAt) : `<a href="${escape(file(id))}.html">${shortTime(startedAt)}</a>`}</td><td class="note">${escape(run.note)}</td><td>${total.latencyMs ? ms(total.latencyMs.p95) : "–"}</td><td>${percent(errorRate(run))}</td><td>${latency.join("</td><td>")}</td><td class="load">${loadText(options)}</td></tr>`;
  };
  return `<div class="scroll"><table><thead><tr><th>Date (UTC)</th><th class="note">Note</th><th>p95</th><th>Errors</th><th>p50</th><th>p99</th><th>Load</th></tr></thead><tbody>${runs.map(row).join("")}</tbody></table></div>`;
}

const document = (title: string, body: string) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${escape(title)} – edgeload</title><style>${STYLE}</style></head><body>
${body}
<footer>Made with <a href="https://edgeload.udus.dev/">edgeload</a></footer>
</body></html>`;

/** The runs of one command, in the order they ran. */
export function sequenceHtml(runs: Compared[], file: FileOf) {
  const passed = runs.filter(({ result }) => outcome(result.status) === "ok").length;
  const [first] = runs;
  const rows = runs.map(({ result, previous }) => {
    const { id: run, total, options } = result.status;
    const state = outcome(result.status);
    const p95 = total.latencyMs ? `${ms(total.latencyMs.p95)}${change(total.latencyMs.p95, previous?.status.total.latencyMs?.p95, ms)}` : "–";
    return `<tr><td class="note"><a href="${escape(file(run))}.html">${escape(result.title)}</a></td><td class="${state === "ok" ? "good" : "bad"}">${state}</td><td>${p95}</td><td>${percent(errorRate(result))}${change(errorRate(result), previous ? errorRate(previous) : undefined, percent)}</td><td>${integer(total.requests)}</td><td>${total.achievedRps.toFixed(1)}</td><td class="load">${loadText(options)}</td></tr>`;
  }).join("");
  return document("Scenarios", `<header><h1>${passed} of ${runs.length} scenarios ended without a failure</h1>
<p>${first ? time(first.result.status.startedAt) : ""}${first?.result.note ? ` · ${escape(first.result.note)}` : ""}</p></header>
<section><h2>Scenarios, in the order they ran</h2><p class="sub">Response times are in milliseconds. Changes are from the previous run with the same settings. Select a scenario for its details.</p>
<div class="scroll"><table><thead><tr><th class="note">Scenario</th><th>Result</th><th>p95</th><th>Errors</th><th>Requests</th><th>Req/s</th><th>Load</th></tr></thead><tbody>${rows}</tbody></table></div></section>`);
}

/** A page without scripts, so that a saved copy looks the same. */
export function html(page: Page, file: FileOf) {
  const { title, note, sequence, status } = page.result;
  const { options, startedAt, total } = status;
  const errors = Object.entries(total.errors).map(([kind, count]) => `${kind} ${integer(count)}`).join(", ");
  return document(title, `<header>${sequence ? `<p><a href="${escape(file(sequence))}.html">All scenarios</a></p>` : ""}<p class="title">${escape(title)}</p><h1>${escape(headline(page))}</h1>
<p>${time(startedAt)} · ${loadText(options)} · from ${sentFrom(status)}${note ? ` · ${escape(note)}` : ""}</p>${keys(page)}
${total.restarts ? `<p style="margin-top:12px">Runners restarted ${total.restarts} times. Each time, the results of up to 2 seconds are missing.</p>` : ""}
${total.droppedIterations ? `<p style="margin-top:12px">${integer(total.droppedIterations)} iterations were skipped because ${isLocal(status) ? "the computer was" : "the runners were"} busy, so the load was lower than set.</p>` : ""}
${criteria(status) ? `<p style="margin-top:12px">Criteria: ${escape(criteria(status))}</p>` : ""}
${errors ? `<p style="margin-top:12px">Errors: ${escape(errors)}</p>` : ""}</header>
${timeline(page)}
<section class="two">${isLocal(status) ? "" : regions(page)}${status.distribution.length ? distribution(page) : ""}</section>
<section><h2>Runs of this test</h2><p class="sub">Response times are in milliseconds.</p>${table(page, file)}</section>`);
}
