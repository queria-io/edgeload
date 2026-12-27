import { isIP } from "node:net";

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const normalizeHost = (host: string) => host.trim().toLowerCase().replace(/\.$/, "");

export function validateHost(raw: string): { ok: true; host: string } | { ok: false; reason: string } {
  const host = normalizeHost(raw);
  if (!host) return { ok: false, reason: "empty hostname is not allowed; specify a public domain name" };
  if (isIP(host.replace(/^\[|\]$/g, "")) !== 0) return { ok: false, reason: "IP literals are not allowed; specify a public domain name" };
  if (host === "localhost" || host.endsWith(".localhost")) return { ok: false, reason: "localhost is not allowed; specify a public domain name" };
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || !labels.every((l) => DNS_LABEL.test(l)) || /^\d+$/.test(labels.at(-1)!)) {
    return { ok: false, reason: "invalid hostname; specify a bare domain name (e.g. api.example.com)" };
  }
  return { ok: true, host };
}

export const matchesZone = (host: string, zones: readonly string[]) => {
  const h = normalizeHost(host);
  return zones.some((raw) => {
    const z = normalizeHost(raw);
    return z.length > 0 && (h === z || h.endsWith(`.${z}`));
  });
};

/** Domains reserved for examples, as in the documentation. Nobody can own them. */
export const isExample = (host: string) => matchesZone(host, ["example.com", "example.net", "example.org", "example"]);

/** The hosts that a test in the cloud can send to: public domain names. */
export function publicHosts(hosts: string[]) {
  const results = hosts.map((raw) => ({ raw, ...validateHost(raw) }));
  const rejected = results.flatMap((result) => result.ok ? [] : [`${result.raw}: ${result.reason}`]);
  if (rejected.length) throw new Error(rejected.join("\n"));
  return results.flatMap((result) => result.ok ? [result.host] : []);
}
