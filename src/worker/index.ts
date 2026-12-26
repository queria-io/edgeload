import * as scenario from "edgeload-scenario";
import type { StartRunRequest } from "../protocol";
import { type Env } from "./coordinator";
import { validate } from "./options";

export { Coordinator } from "./coordinator";
export { Runner } from "./runner";

async function authorized(header: string | null, token: string | undefined) {
  if (!header || !token) return false;
  const encoder = new TextEncoder();
  const digest = (value: string) => crypto.subtle.digest("SHA-256", encoder.encode(value));
  const [expected, supplied] = await Promise.all([digest(`Bearer ${token}`), digest(header)]);
  return crypto.subtle.timingSafeEqual(expected, supplied);
}

export default {
  async fetch(request: Request, env: Env) {
    if (!await authorized(request.headers.get("Authorization"), env.EDGELOAD_TOKEN)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const path = new URL(request.url).pathname;
    if (path === "/health") return new Response(null, { status: 204 });
    if (path === "/runs" && request.method === "POST") {
      let options;
      try {
        const body = await request.json<StartRunRequest>();
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid start request");
        const { overrides } = body;
        if (overrides !== undefined && (!overrides || typeof overrides !== "object" || Array.isArray(overrides))) {
          throw new Error("Invalid run overrides");
        }
        options = { ...scenario.options, ...overrides };
        validate(options);
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : "Invalid run options" }, { status: 400 });
      }
      const id = crypto.randomUUID();
      return Response.json(await env.COORDINATOR.getByName(id).start(id, options), { status: 201 });
    }
    const id = /^\/runs\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (id && (request.method === "GET" || request.method === "DELETE")) {
      const status = await env.COORDINATOR.getByName(id).status(request.method === "DELETE");
      if (status) return Response.json(status);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
