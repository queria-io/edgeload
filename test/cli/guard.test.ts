import { describe, expect, it, vi } from "vitest";
import { hasVerifyTxtRecord, isExample, matchesZone, ownershipHelp, parseTxtData, verifyTargets } from "../../src/cli/guard";

const toUrl = (input: Parameters<typeof fetch>[0]) =>
  input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url);

describe("guard pure helpers", () => {
  it("matches exact zones and subdomains without suffix confusion", () => {
    const zones = ["example.com", "Service.Example.Org."];
    expect(matchesZone("example.com", zones)).toBe(true);
    expect(matchesZone("api.example.com", zones)).toBe(true);
    expect(matchesZone("a.b.service.example.org", zones)).toBe(true);
    expect(matchesZone("notexample.com", zones)).toBe(false);
    expect(matchesZone("example.com.evil.test", zones)).toBe(false);
  });

  it("parses TXT records and avoids token prefix collisions", () => {
    expect(parseTxtData('"edgeload-verify=" "tok123"')).toBe("edgeload-verify=tok123");
    expect(hasVerifyTxtRecord({ Status: 0, Answer: [{ type: 16, data: '"v=1; edgeload-verify=tok123"' }] }, "tok123")).toBe(true);
    expect(hasVerifyTxtRecord({ Status: 0, Answer: [{ type: 16, data: '"edgeload-verify=tok123456"' }] }, "tok123")).toBe(false);
    expect(hasVerifyTxtRecord({ Status: 0, Answer: [{ type: 5, data: '"edgeload-verify=tok123"' }] }, "tok123")).toBe(false);
    expect(hasVerifyTxtRecord({ Status: 3, Answer: [{ type: 16, data: '"edgeload-verify=tok123"' }] }, "tok123")).toBe(false);
  });
});

describe("help for unverified hosts", () => {
  it("names the proof for each host, and what to do about the login", () => {
    const help = ownershipHelp(["a.test", "b.test"], "tok1", "current");
    for (const host of ["a.test", "b.test"]) {
      expect(help).toContain(`https://${host}/.well-known/edgeload-tok1.txt`);
      expect(help).toContain(`_edgeload.${host} TXT "edgeload-verify=tok1"`);
    }
    expect(help).toContain("Your current login has no access to it");
    expect(ownershipHelp(["a.test"], "tok1", "none")).toContain("Log in: npx wrangler login");
  });

  it("knows the domains reserved for examples", () => {
    expect(["example.com", "api.example.com", "example.org"].every(isExample)).toBe(true);
    expect(["myexample.com", "example.dev"].some(isExample)).toBe(false);
  });
});

describe("verifyTargets", () => {
  it("rejects empty names, localhost, and IP literals without network calls", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const result = await verifyTargets(
      ["", "localhost", "sub.localhost", "127.0.0.1", "[::1]", "2001:db8::1"],
      { verifyToken: "tok", accountId: "acc", apiToken: "secret" },
      fetchFn,
    );
    expect(fetchFn).not.toHaveBeenCalled();
    expect(result.allowed).toEqual([]);
    expect(result.rejected.map((r) => r.host)).toEqual(["", "localhost", "sub.localhost", "127.0.0.1", "[::1]", "2001:db8::1"]);
  });

  it("paginates Cloudflare zones and allows active apex/subdomains without further calls", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = toUrl(input);
      expect(url.pathname).toBe("/client/v4/zones");
      expect(url.searchParams.get("account.id")).toBe("acc-1");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer cf-tok");
      const page = url.searchParams.get("page");
      return Response.json(
        page === "1"
          ? { success: true, result: [{ name: "one.test", status: "active" }, { name: "pending.test", status: "pending" }], result_info: { total_pages: 2 } }
          : { success: true, result: [{ name: "two.test", status: "active" }], result_info: { total_pages: 2 } },
      );
    });

    const result = await verifyTargets(
      ["one.test", "api.two.test"],
      { verifyToken: "tok", accountId: "acc-1", apiToken: "cf-tok" },
      fetchFn,
    );
    expect(result).toEqual({ allowed: ["one.test", "api.two.test"], rejected: [], unverified: [], accounts: [] });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("lists every zone the login can access when no account is given", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      expect(toUrl(input).searchParams.has("account.id")).toBe(false);
      return Response.json({ success: true, result: [{ name: "one.test", status: "active" }], result_info: { total_pages: 1 } });
    });
    const result = await verifyTargets(["api.one.test"], { verifyToken: "tok", apiToken: "cf-tok" }, fetchFn);
    expect(result).toEqual({ allowed: ["api.one.test"], rejected: [], unverified: [], accounts: [] });
  });

  it("verifies via a single non-redirecting .well-known GET and skips DoH on success", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      expect(toUrl(input).toString()).toBe("https://api.example.com/.well-known/edgeload-deadbeef.txt");
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response("  deadbeef\n", { status: 200 });
    });

    const result = await verifyTargets(["api.example.com"], { verifyToken: "deadbeef" }, fetchFn);
    expect(result).toEqual({ allowed: ["api.example.com"], rejected: [], unverified: [], accounts: [] });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("rejects .well-known redirects and body mismatches, falling through to DoH TXT", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const url = toUrl(input);
      if (url.hostname === "redirect.test") {
        return new Response(null, { status: 302, headers: { location: "https://other.test/.well-known/edgeload-tok1.txt" } });
      }
      if (url.hostname === "mismatch.test") return new Response("wrong", { status: 200 });
      if (url.hostname === "cloudflare-dns.com") {
        expect((init?.headers as Record<string, string>)?.accept).toBe("application/dns-json");
        if (url.searchParams.get("name") === "_edgeload.redirect.test") {
          return Response.json({ Status: 0, Answer: [{ type: 16, data: '"edgeload-verify=" "tok1"' }] });
        }
        return Response.json({ Status: 3 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await verifyTargets(["redirect.test", "mismatch.test"], { verifyToken: "tok1" }, fetchFn);
    expect(result.allowed).toEqual(["redirect.test"]);
    expect(result.unverified).toEqual(["mismatch.test"]);
  });

  it("falls through to .well-known and DoH when Cloudflare API fails", async () => {
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = toUrl(input);
      if (url.hostname === "api.cloudflare.com") return new Response("Forbidden", { status: 403 });
      if (url.hostname === "wk.test") return new Response("tok-xyz", { status: 200 });
      if (url.hostname === "dns.test") return new Response("Not Found", { status: 404 });
      if (url.hostname === "cloudflare-dns.com") {
        return Response.json({ Status: 0, Answer: [{ type: 16, data: '"edgeload-verify=tok-xyz"' }] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await verifyTargets(
      ["wk.test", "dns.test"],
      { verifyToken: "tok-xyz", accountId: "acc", apiToken: "bad" },
      fetchFn,
    );
    expect(result).toEqual({ allowed: ["wk.test", "dns.test"], rejected: [], unverified: [], accounts: [] });
  });

  it("checks methods in order: zone -> .well-known -> DNS TXT", async () => {
    const order: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      const url = toUrl(input);
      order.push(`${url.hostname}${url.pathname}`);
      if (url.hostname === "api.cloudflare.com") return Response.json({ success: true, result: [], result_info: { total_pages: 1 } });
      if (url.hostname === "target.test") return new Response("nope", { status: 404 });
      return Response.json({ Status: 0, Answer: [{ type: 16, data: '"edgeload-verify=ord"' }] });
    });

    const result = await verifyTargets(["target.test"], { verifyToken: "ord", accountId: "acc", apiToken: "api" }, fetchFn);
    expect(result).toEqual({ allowed: ["target.test"], rejected: [], unverified: [], accounts: [] });
    expect(order).toEqual([
      "api.cloudflare.com/client/v4/zones",
      "target.test/.well-known/edgeload-ord.txt",
      "cloudflare-dns.com/dns-query",
    ]);
  });
});
