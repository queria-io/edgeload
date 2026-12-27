import { isIP } from "node:net";

export interface GuardContext { verifyToken: string; accountId?: string; apiToken?: string }
export interface GuardResult {
  allowed: string[];
  /** Not a hostname that can be tested. */
  rejected: { host: string; reason: string }[];
  /** Valid, but without a proof that you own them. */
  unverified: string[];
  /** The Cloudflare accounts that have the zones of the hosts. */
  accounts: string[];
}
interface Zone { name: string; accountId?: string }

const CF_ZONES_URL = "https://api.cloudflare.com/client/v4/zones";
const DOH_URL = "https://cloudflare-dns.com/dns-query";
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const normalizeHost = (host: string) => host.trim().toLowerCase().replace(/\.$/, "");

export function validateHost(raw: string): { ok: true; host: string } | { ok: false; reason: string } {
  const host = normalizeHost(raw);
  if (!host) return { ok: false, reason: "empty hostname is not allowed; specify a domain name you own" };
  if (isIP(host.replace(/^\[|\]$/g, "")) !== 0) return { ok: false, reason: "IP literals are not allowed; specify a domain name you own" };
  if (host === "localhost" || host.endsWith(".localhost")) return { ok: false, reason: "localhost is not allowed; specify a domain name you own" };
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

export const parseTxtData = (raw: string) => {
  const s = raw.trim();
  if (!s.startsWith('"')) return s;
  const parts = s.match(/"(?:\\.|[^"\\])*"/g);
  return parts ? parts.map((p) => p.slice(1, -1).replace(/\\(.)/g, "$1")).join("") : s;
};

export const hasVerifyTxtRecord = (body: unknown, token: string) => {
  const { Status, Answer } = (body ?? {}) as { Status?: unknown; Answer?: { type?: unknown; data?: unknown }[] };
  if (!token || Status !== 0 || !Array.isArray(Answer)) return false;
  const expected = `edgeload-verify=${token}`;
  return Answer.some((a) => a?.type === 16 && typeof a.data === "string" && parseTxtData(a.data).split(/[\s;]+/).includes(expected));
};

/** Domains reserved for examples, as in the documentation. Nobody can own them. */
export const isExample = (host: string) => matchesZone(host, ["example.com", "example.net", "example.org", "example"]);

export const ownershipHelp = (hosts: string[], token: string, login?: "current" | "none") => [
  `Could not confirm that you own ${hosts.join(", ")}. With --on, edgeload only sends to hosts of your own.`,
  "Without --on, the requests come from this computer and need no proof.",
  "",
  "If the domain is in your Cloudflare account:",
  login === "current" ? "  Your current login has no access to it. Log in to the account that has it: npx wrangler login"
    : login ? "  Log in: npx wrangler login" : "  Set CLOUDFLARE_API_TOKEN to a token that can read its zone",
  "",
  "If it is not on Cloudflare, do one of these:",
  "  Serve a file that contains only this text",
  `    ${token}`,
  "  at",
  ...hosts.map((host) => `    https://${host}/.well-known/edgeload-${encodeURIComponent(token)}.txt`),
  "  or add a DNS record",
  ...hosts.map((host) => `    _edgeload.${host} TXT "edgeload-verify=${token}"`),
  "",
  "More: https://edgeload.udus.dev/how-it-works/#allowed-hosts",
].join("\n");

async function listAccountZones(accountId: string | undefined, apiToken: string, fetchFn: typeof fetch): Promise<Zone[]> {
  const zones: Zone[] = [];
  const account = accountId ? `account.id=${encodeURIComponent(accountId)}&` : "";
  for (let page = 1; page <= 100; page++) {
    const url = `${CF_ZONES_URL}?${account}page=${page}&per_page=50`;
    try {
      const res = await fetchFn(url, {
        redirect: "manual", signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${apiToken}`, Accept: "application/json" },
      });
      if (!res.ok) break;
      const body = (await res.json()) as { success?: boolean; result?: { name?: string; status?: string; account?: { id?: string } }[]; result_info?: { total_pages?: number } };
      if (!body.success || !Array.isArray(body.result)) break;
      for (const z of body.result) {
        if (typeof z?.name === "string" && (z.status === undefined || z.status === "active")) zones.push({ name: normalizeHost(z.name), accountId: z.account?.id });
      }
      if (!body.result.length || typeof body.result_info?.total_pages !== "number" || page >= body.result_info.total_pages) break;
    } catch { break; }
  }
  return zones;
}

async function checkWellKnown(host: string, token: string, fetchFn: typeof fetch): Promise<boolean> {
  try {
    const res = await fetchFn(`https://${host}/.well-known/edgeload-${encodeURIComponent(token)}.txt`, {
      redirect: "manual", signal: AbortSignal.timeout(5_000),
    });
    if (res.status !== 200 || (res.url && normalizeHost(new URL(res.url).hostname) !== host)) {
      await res.body?.cancel().catch(() => {});
      return false;
    }
    return (await res.text()).trim() === token;
  } catch { return false; }
}

async function checkDnsTxt(host: string, token: string, fetchFn: typeof fetch): Promise<boolean> {
  const url = `${DOH_URL}?name=${encodeURIComponent(`_edgeload.${host}`)}&type=TXT`;
  try {
    const res = await fetchFn(url, {
      redirect: "manual", signal: AbortSignal.timeout(5_000), headers: { accept: "application/dns-json" },
    });
    return res.ok && hasVerifyTxtRecord(await res.json(), token);
  } catch { return false; }
}

export const verifyTargets: (hosts: string[], ctx: GuardContext, fetchFn?: typeof fetch) => Promise<GuardResult> =
  async (hosts, ctx, fetchFn = globalThis.fetch) => {
    const allowed: string[] = [];
    const rejected: { host: string; reason: string }[] = [];
    const unverified: string[] = [];
    const accounts: string[] = [];
    const valid: string[] = [];
    for (const raw of hosts) {
      const v = validateHost(raw);
      if (v.ok) valid.push(v.host);
      else rejected.push({ host: raw, reason: v.reason });
    }
    if (!valid.length) return { allowed, rejected, unverified, accounts };

    const token = ctx.verifyToken.trim();
    const zones = ctx.apiToken ? await listAccountZones(ctx.accountId, ctx.apiToken, fetchFn) : [];
    for (const host of valid) {
      const zone = zones.find(({ name }) => matchesZone(host, [name]));
      if (zone?.accountId) accounts.push(zone.accountId);
      if (zone || (token && (await checkWellKnown(host, token, fetchFn) || await checkDnsTxt(host, token, fetchFn)))) {
        allowed.push(host);
      } else {
        unverified.push(host);
      }
    }
    return { allowed, rejected, unverified, accounts };
  };
