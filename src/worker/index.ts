import config from "edgeload-config";
import type { StartRunRequest } from "../protocol";
import { placement, type Env } from "./coordinator";
import { runOptions } from "./options";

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
    const url = new URL(request.url);
    if (!await authorized(request.headers.get("Authorization"), env.EDGELOAD_TOKEN)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const path = url.pathname;
    if (path === "/health") return new Response(env.DEPLOYED ?? "");
    if (path === `/deploys/${env.DEPLOYED}/runs` && request.method === "POST") {
      let options;
      let name;
      let values;
      try {
        const body = await request.json<StartRunRequest>();
        if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Invalid start request");
        const { overrides } = body;
        values = body.values ?? {};
        if (typeof values !== "object" || Array.isArray(values)) throw new Error("Invalid values: expected setup to return an object");
        name = body.scenario;
        const scenario = Object.hasOwn(config.scenarios, name) ? config.scenarios[name] : undefined;
        if (!scenario) throw new Error("Unknown scenario");
        if (overrides !== undefined && (!overrides || typeof overrides !== "object" || Array.isArray(overrides))) {
          throw new Error("Invalid run overrides");
        }
        options = runOptions(scenario, overrides);
        placement(options);
      } catch (err) {
        return Response.json({ error: err instanceof Error ? err.message : "Invalid run options" }, { status: 400 });
      }
      const id = crypto.randomUUID();
      const coordinator = env.COORDINATOR.getByName(id);
      const ready = await coordinator.prepare(id, options, env.DEPLOYED).catch((err) => {
        console.error("Could not reach the coordinator", err);
        return false;
      });
      if (!ready) return Response.json({ error: "The new version has not reached every region yet" }, { status: 503 });
      return Response.json(await coordinator.start(id, name, options, values), { status: 201 });
    }
    const id = /^\/runs\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (id && (request.method === "GET" || request.method === "DELETE")) {
      const status = await env.COORDINATOR.getByName(id).status(request.method === "DELETE");
      if (status) return Response.json(status);
    }
    const ended = /^\/runs\/([0-9a-f-]{36})\/result$/.exec(path)?.[1];
    if (ended && request.method === "GET") {
      const result = await env.COORDINATOR.getByName(ended).result();
      if (result) return Response.json(result);
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
