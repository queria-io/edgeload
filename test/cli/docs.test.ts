import { globSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("imports what the configs in the docs use", () => {
  const configs = globSync("website/docs/**/*.mdx").flatMap((path) =>
    [...readFileSync(path, "utf8").matchAll(/```ts title="edgeload.config.ts"[^\n]*\n(.+?)\n```/gs)].map(([, code]) => ({ path, code })));
  expect(configs.length).toBeGreaterThan(0);
  expect(configs.filter(({ code }) => !code?.startsWith("import {"))).toEqual([]);
});
