import type { Scenario } from "../../../src/protocol";
import * as scenario from "./scenario";

export const scenarios: Record<string, Scenario> = {
  "scenario.js": scenario,
  "broken.js": { options: { rate: 10, duration: "1s", regions: ["wnam"] }, default: async () => { throw new Error("broken"); } },
};
