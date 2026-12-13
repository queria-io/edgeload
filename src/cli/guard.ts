export interface GuardContext {
  verifyToken: string;
  accountId?: string;
  apiToken?: string;
}

export interface GuardResult {
  allowed: string[];
  rejected: { host: string; reason: string }[];
}

export const verifyTargets: (hosts: string[], ctx: GuardContext) => Promise<GuardResult> =
  async (hosts) => ({
    allowed: [],
    rejected: hosts.map((host) => ({ host, reason: "not implemented" })),
  });
