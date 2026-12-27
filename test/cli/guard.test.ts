import { describe, expect, it } from "vitest";
import { isExample, matchesZone, publicHosts } from "../../src/cli/guard";

describe("guard", () => {
  it("matches exact zones and subdomains without suffix confusion", () => {
    const zones = ["example.com", "Service.Example.Org."];
    expect(matchesZone("example.com", zones)).toBe(true);
    expect(matchesZone("api.example.com", zones)).toBe(true);
    expect(matchesZone("a.b.service.example.org", zones)).toBe(true);
    expect(matchesZone("notexample.com", zones)).toBe(false);
    expect(matchesZone("example.com.evil.test", zones)).toBe(false);
  });

  it("knows the domains reserved for examples", () => {
    expect(["example.com", "api.example.com", "example.org"].every(isExample)).toBe(true);
    expect(["myexample.com", "example.dev"].some(isExample)).toBe(false);
  });

  it("rejects names that a cloud cannot reach, and names all of them", () => {
    expect(publicHosts(["API.one.test.", "two.test"])).toEqual(["api.one.test", "two.test"]);
    const bad = ["", "localhost", "sub.localhost", "127.0.0.1", "[::1]", "2001:db8::1", "nodots"];
    try {
      publicHosts(["one.test", ...bad]);
      expect.unreachable();
    } catch (error) {
      expect(String(error).split("\n")).toHaveLength(bad.length);
    }
  });
});
