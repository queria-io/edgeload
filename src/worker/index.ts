import config from "edgeload-config";
import type { StartRunRequest } from "../protocol";
import { type Env } from "./coordinator";
import { validate } from "./options";
import { html, sequenceHtml } from "./page";

export { History } from "./history";
export { Coordinator } from "./coordinator";
export { Runner } from "./runner";

async function authorized(header: string | null, token: string | undefined) {
  if (!header || !token) return false;
  const encoder = new TextEncoder();
  const digest = (value: string) => crypto.subtle.digest("SHA-256", encoder.encode(value));
  const [expected, supplied] = await Promise.all([digest(`Bearer ${token}`), digest(header)]);
  return crypto.subtle.timingSafeEqual(expected, supplied);
}

const ID = /^[0-9a-f-]{36}$/;
const label = (value: unknown) => typeof value === "string" ? value.slice(0, 500) : "";

/** For anyone who has the link: the id is random and cannot be guessed. */
async function resultPage(id: string, env: Env) {
  const history = env.HISTORY.getByName("history");
  const page = await history.page(id);
  const sequence = page ? [] : await history.sequence(id);
  if (!page && !sequence.length) return new Response("Not found", { status: 404 });
  return new Response(page ? html(page) : sequenceHtml(sequence), {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex",
    },
  });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const shared = /^\/r\/([0-9a-f-]{36})$/.exec(url.pathname)?.[1];
    if (shared && request.method === "GET") return resultPage(shared, env);
    if (!await authorized(request.headers.get("Authorization"), env.EDGELOAD_TOKEN)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const path = url.pathname;
    if (path === "/health") return new Response(env.DEPLOYED ?? "");
    if (path === "/runs" && request.method === "POST") {
      let options;
      let labels;
      let name;
      try {
        const body = await request.json<StartRunRequest>();
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid start request");
        const { overrides, sequence } = body;
        name = body.scenario;
        const scenario = Object.hasOwn(config.scenarios, name) ? config.scenarios[name] : undefined;
        if (!scenario) throw new Error("Unknown scenario");
        if (sequence !== undefined && !(typeof sequence === "string" && ID.test(sequence))) throw new Error("Invalid sequence");
        if (overrides !== undefined && (!overrides || typeof overrides !== "object" || Array.isArray(overrides))) {
          throw new Error("Invalid run overrides");
        }
        const { url: _url, run: _run, ...defaults } = scenario;
        options = { ...defaults, ...overrides };
        validate(options);
        labels = { title: label(body.title) || "edgeload", note: label(body.note), sequence: sequence ?? null };
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : "Invalid run options" }, { status: 400 });
      }
      const id = crypto.randomUUID();
      return Response.json(await env.COORDINATOR.getByName(id).start(id, name, options, labels), { status: 201 });
    }
    const id = /^\/runs\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (id && (request.method === "GET" || request.method === "DELETE")) {
      const status = await env.COORDINATOR.getByName(id).status(request.method === "DELETE");
      if (status) return Response.json(status);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
