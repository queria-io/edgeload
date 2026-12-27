import { defineConfig } from "edgeload";

export default defineConfig({
  name: "edgeload-target",
  scenarios: {
    page: {
      url: "https://edgeload-target.udus.workers.dev/",
      check: async (res) => (await res.text()).includes("edgeload target"),
      rate: 5,
      rampTo: 15,
      duration: "10s",
      pass: { errorRate: 0.01 },
    },
  },
});
