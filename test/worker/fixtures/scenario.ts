import type { Http, Options } from "../../../src/protocol";

export const options: Options = { rate: 20, duration: "2s", regions: ["wnam"] };

export default async function run(http: Http, env: Record<string, string>) {
  const response = await http.get("https://target.test/", { headers: { "x-key": env.API_KEY ?? "", "x-env": Object.keys(env).join() } });
  const next = response.headers.get("x-test-target");
  if (next) await http.get(next);
}
