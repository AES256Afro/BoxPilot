/**
 * One read of the GitHub repositories the token can see: each repository's security settings and its
 * open Dependabot, secret scanning and code scanning alerts. Archived repositories are listed and
 * skipped. Secret alerts carry the kind of secret and where, never its value.
 */
import { mapLimited } from "../cloudflare/collect.mjs";
import { isRepoName } from "./client.mjs";

const str = (value, max = 300) => (typeof value === "string" ? value.slice(0, max) : null);
const part = (answer, map = (value) => value) => (answer.ok ? { ok: true, value: map(answer.result), ...(answer.truncated ? { truncated: true } : {}) } : { ok: false, denied: Boolean(answer.denied), missing: Boolean(answer.missing), message: answer.message ?? "could not be read" });

function dependabotAlert(alert) {
  const advisory = alert?.security_advisory ?? {};
  const vulnerability = alert?.security_vulnerability ?? {};
  const cve = (Array.isArray(advisory.identifiers) ? advisory.identifiers : []).find((entry) => entry?.type === "CVE")?.value ?? null;
  return {
    number: Number.isInteger(alert?.number) ? alert.number : null,
    package: str(vulnerability.package?.name ?? alert?.dependency?.package?.name, 200),
    ecosystem: str(vulnerability.package?.ecosystem ?? alert?.dependency?.package?.ecosystem, 40),
    manifest: str(alert?.dependency?.manifest_path, 300),
    scope: str(alert?.dependency?.scope, 20),
    severity: str(vulnerability.severity ?? advisory.severity, 20),
    ghsa: str(advisory.ghsa_id, 40),
    cve: str(cve, 40),
    summary: str(advisory.summary, 300),
    vulnerableRange: str(vulnerability.vulnerable_version_range, 120),
    patched: str(vulnerability.first_patched_version?.identifier, 60),
    createdAt: str(alert?.created_at, 40),
    url: str(alert?.html_url, 300),
  };
}

function secretAlert(alert) {
  return {
    number: Number.isInteger(alert?.number) ? alert.number : null,
    type: str(alert?.secret_type_display_name ?? alert?.secret_type, 120),
    validity: str(alert?.validity, 20),
    pushProtectionBypassed: alert?.push_protection_bypassed === true,
    publiclyLeaked: alert?.publicly_leaked === true,
    createdAt: str(alert?.created_at, 40),
    url: str(alert?.html_url, 300),
  };
}

function codeAlert(alert) {
  return {
    number: Number.isInteger(alert?.number) ? alert.number : null,
    rule: str(alert?.rule?.id, 120),
    description: str(alert?.rule?.description, 300),
    severity: str(alert?.rule?.security_severity_level ?? alert?.rule?.severity, 20),
    tool: str(alert?.tool?.name, 60),
    path: str(alert?.most_recent_instance?.location?.path, 300),
    url: str(alert?.html_url, 300),
  };
}

async function readRepo(reader, entry) {
  const name = entry.full_name;
  const base = {
    name,
    private: entry.private === true,
    archived: entry.archived === true,
    fork: entry.fork === true,
    defaultBranch: str(entry.default_branch, 120),
    pushedAt: str(entry.pushed_at, 40),
    url: str(entry.html_url, 300),
  };
  if (base.archived) return { ...base, skipped: "archived" };
  const [details, vulnerabilityAlerts, dependabot, secrets, code] = await Promise.all([
    reader.get(`/repos/${name}`),
    reader.get(`/repos/${name}/vulnerability-alerts`),
    reader.list(`/repos/${name}/dependabot/alerts`, { state: "open" }),
    reader.list(`/repos/${name}/secret-scanning/alerts`, { state: "open", hide_secret: "true" }),
    reader.list(`/repos/${name}/code-scanning/alerts`, { state: "open" }),
  ]);
  const security = details.ok ? details.result?.security_and_analysis ?? null : null;
  const statusOf = (key) => (typeof security?.[key]?.status === "string" ? security[key].status : null);
  return {
    ...base,
    settings: details.ok ? { ok: true, value: {
      secretScanning: statusOf("secret_scanning"),
      pushProtection: statusOf("secret_scanning_push_protection"),
      dependabotUpdates: statusOf("dependabot_security_updates"),
    } } : part(details),
    // 404 here means "turned off", not "could not read".
    dependabotOn: vulnerabilityAlerts.ok ? { ok: true, value: true } : vulnerabilityAlerts.missing ? { ok: true, value: false } : part(vulnerabilityAlerts),
    // A feature that is off has no alerts to read; whether it should be on is its own check.
    dependabot: dependabot.off ? { ok: true, value: [], off: true } : part(dependabot, (alerts) => alerts.map(dependabotAlert)),
    secrets: secrets.off ? { ok: true, value: [], off: true } : part(secrets, (alerts) => alerts.map(secretAlert)),
    // Code scanning answers 404 when no analysis was ever uploaded, and 403 when it is not set up:
    // nothing to report either way, not unread.
    code: code.missing || code.off ? { ok: true, value: [], none: true } : part(code, (alerts) => alerts.map(codeAlert)),
  };
}

/**
 * @param {ReturnType<typeof import("./client.mjs").createGithubReader>} reader
 * @param {{ now?: () => Date, repoLimit?: number, only?: string[] | null }} [options]
 */
export async function collectGithub(reader, { now = () => new Date(), repoLimit = 100, only = null } = {}) {
  const startedAt = now().toISOString();
  const me = await reader.whoAmI();
  if (!me.ok) return { ok: false, startedAt, finishedAt: now().toISOString(), message: me.denied ? "GitHub did not accept this token: it may have expired or been revoked" : me.message, repos: [], requests: reader.requests.slice() };
  const listed = await reader.list("/user/repos", { affiliation: "owner", sort: "pushed" });
  if (!listed.ok) return { ok: false, startedAt, finishedAt: now().toISOString(), token: me, message: listed.message, repos: [], requests: reader.requests.slice() };
  const wanted = Array.isArray(only) && only.length ? new Set(only.map((name) => name.toLowerCase())) : null;
  const entries = listed.result.filter((entry) => isRepoName(entry?.full_name) && (!wanted || wanted.has(entry.full_name.toLowerCase()))).slice(0, repoLimit);
  const repos = await mapLimited(entries, 4, (entry) => readRepo(reader, entry));
  return {
    ok: true,
    startedAt,
    finishedAt: now().toISOString(),
    token: { login: me.login, kind: me.kind, scopes: me.scopes, expiresOn: me.expiresOn },
    truncated: Boolean(listed.truncated) || listed.result.length > repoLimit,
    repos,
    requests: reader.requests.slice(),
  };
}
