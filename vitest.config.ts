import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { BINDINGS } from "./src/protocol.ts";

export default defineConfig({
  plugins: [cloudflareTest({
    main: "./src/worker/index.ts",
    miniflare: {
      compatibilityDate: "2026-08-15",
      bindings: { EDGELOAD_TOKEN: "local-test-token", ALLOWED_HOSTS: "target.test", SCENARIO_SECRETS: "API_KEY", API_KEY: "secret-value", DEPLOYED: "this-deploy" },
      durableObjects: Object.fromEntries(Object.values(BINDINGS).map(({ binding, className }) =>
        [binding, { className, useSQLite: true }])),
      outboundService: "target",
      serviceBindings: { TARGET: "target" },
      workers: [{
        name: "target",
        modules: true,
        scriptPath: "./test/worker/fixtures/target.mjs",
        compatibilityDate: "2026-08-15",
      }],
    },
  })],
  resolve: {
    alias: { "edgeload-scenarios": fileURLToPath(new URL("./test/worker/fixtures/scenarios.ts", import.meta.url)) },
  },
  test: { include: ["test/worker/**/*.test.ts"] },
});
