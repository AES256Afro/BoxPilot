/* What GET /api/v1/account-audit answers (server/audit.mjs status()). */

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type FindingStatus = "pass" | "fail" | "unknown" | "unavailable";
export type AuditSource = "cloudflare" | "github" | "google";

export interface Finding {
  key: string;
  source: AuditSource;
  check: string;
  subject: { kind: string; name: string; id?: string | null; parent?: string | null };
  status: FindingStatus;
  severity: Severity;
  title: string;
  /** What a failure found ("Push protection is off"); a run saved before it existed has none. */
  problem?: string | null;
  detail?: string | null;
  fix?: { summary: string; steps?: string[]; link?: string | null; links?: Array<{ label: string; url: string }> } | null;
}

export interface CloudflareZone {
  id: string; name: string; status: string | null; paused: boolean | null; plan: string | null;
  ssl: string | null; minTls: string | null; dnssec: string | null; aiTraining: string | null; records: number | null;
  customRules: Array<{ description: string | null; action: string | null; enabled: boolean; expression: string }> | null;
  redirects: Array<{ description: string | null; enabled: boolean; target: string | null; status: number | null }> | null;
}
export interface CloudflareToken { id: string; name: string; status: string; expiresOn: string | null; lastUsedOn?: string | null; permissions: number; canWrite: boolean }
export interface CloudflareAccount {
  id: string; name: string; workersSubdomain: string | null;
  workers: Array<{ name: string; modifiedOn: string | null; workersDev?: boolean | null; domains: string[] }> | null;
  tunnels: Array<{ id: string; name: string; status: string; connections: number; createdAt?: string | null }> | null;
  tokens: CloudflareToken[] | null;
}
export interface CloudflareInventory {
  token: { kind: string; id: string | null; status: string; expiresOn: string | null } | null;
  zones: CloudflareZone[];
  accounts: CloudflareAccount[];
  userTokens: CloudflareToken[] | null;
  requests: number;
}
export interface GithubRepo {
  name: string; private: boolean; archived: boolean; fork: boolean; pushedAt: string | null; url: string; skipped: string | null;
  dependabotOn: boolean | null; secretScanning: boolean | null; pushProtection: boolean | null;
  dependencyAlerts: number | null; secretAlerts: number | null; codeAlerts: number | null;
}
export interface GithubInventory {
  token: { login: string | null; kind: string; expiresOn: string | null } | null;
  truncated: boolean;
  repos: GithubRepo[];
  requests: number;
}

export interface RunSummary {
  startedAt: string | null;
  finishedAt: string | null;
  by: string | null;
  counts: Partial<Record<Severity, number>>;
  sources: Partial<Record<AuditSource, { ok: boolean; message: string | null; requests: number }>>;
  error: string | null;
}

export interface AuditStatus {
  settings: { enabled: boolean; everyHours: number; githubRepos: string[] };
  intervalChoices: number[];
  tokens: Partial<Record<AuditSource, { saved: boolean; savedAt: string | null }>> | null;
  running: boolean;
  runningSince: string | null;
  nextAt: string | null;
  latest: (RunSummary & {
    lastAttempt: RunSummary | null;
    inventory: { cloudflare?: CloudflareInventory | null; github?: GithubInventory | null };
    results: Finding[];
  }) | null;
  changes: { appeared: string[]; fixed: Array<Pick<Finding, "key" | "severity" | "title" | "subject" | "source">>; unchecked: string[]; since: string | null } | null;
  history: RunSummary[];
  severities: Severity[];
}

export function isAuditStatus(value: unknown): value is AuditStatus {
  if (!value || typeof value !== "object") return false;
  const body = value as Partial<AuditStatus>;
  return Boolean(body.settings && typeof body.settings === "object" && Array.isArray(body.intervalChoices) && Array.isArray(body.history));
}
