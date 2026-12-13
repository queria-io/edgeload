import type { Http, Options } from "../../../src/protocol";

export const options: Options = { rate: 20, duration: "2s", regions: ["wnam"] };

export default async function run(http: Http) {
  const response = await http.get("https://target.test/");
  const next = response.headers.get("x-test-target");
  if (next) await http.get(next);
}
