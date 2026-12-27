import { defineConfig } from "../../../src/config";

export default defineConfig({
  scenarios: {
    main: {
      rate: 20, duration: "2s", regions: ["wnam"],
      run: async (http, env) => {
        const response = await http.get("https://target.test/", { headers: { "x-key": env.API_KEY ?? "", "x-env": Object.keys(env).join() } });
        const next = response.headers.get("x-test-target");
        if (next) await http.get(next);
      },
    },
    url: { url: "https://target.test/", rate: 20, duration: "1s", regions: ["wnam"] },
    login: { url: "https://target.test/", headers: ({ token, API_KEY }) => ({ "x-key": token, "x-env": API_KEY ? "API_KEY" : "" }), rate: 20, duration: "1s", regions: ["wnam"] },
    broken: { rate: 10, duration: "1s", regions: ["wnam"], run: async () => { throw new Error("broken"); } },
  },
});
