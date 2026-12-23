import { useCallback, useEffect, useMemo, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import { onPageRefresh } from "../../shell/refresh";
import { useOperation } from "../../shell/ApproveDialog";
import { readJson } from "../../http";
import { Button, EmptyState, Field, KeyValue, Notice, PageHeader, Panel, RelativeTime, SecretInput, Select, Segmented, Sheet, StatusChip, Switch, Table, Tag, Textarea, riskOf, saveFile, useUrlParam, type KeyValueItem, type Status, type TableColumn } from "../../ui";
import { isAuditStatus, type AuditSource, type AuditStatus, type CloudflareToken, type CloudflareZone, type Finding, type GithubRepo, type Severity } from "./types";
import "./audit.css";

/*
 * Audit (M117, ADR-021): BoxPilot reads the owner's Cloudflare account and GitHub repositories with
 * read-only tokens, on a cadence, and lists what it found with the fix for each. Nothing on this
 * page can change Cloudflare or GitHub: the only things it changes are BoxPilot's own (the cadence,
 * the list of repositories, and which read-only token is saved). Owner only, because the results
 * map the whole account.
 */

/** The permissions each read-only token needs, as the token pages name them (packages/audit says the same). */
const cloudflarePermissions = [
  "Account · Account Settings · Read", "Account · Workers Scripts · Read", "Account · Cloudflare Tunnel · Read", "Account · Account API Tokens · Read",
  "Zone · Zone · Read", "Zone · Zone Settings · Read", "Zone · DNS · Read", "Zone · Zone WAF · Read", "Zone · Single Redirect · Read", "Zone · Bot Management · Read", "Zone · Workers Routes · Read",
  "User · API Tokens · Read",
  "Account · Cloudflare Pages · Read (only if a site is on Pages)",
];
const githubPermissions = ["Repository access · All repositories, or the ones to audit", "Metadata · Read (always on)", "Administration · Read", "Dependabot alerts · Read", "Secret scanning alerts · Read", "Code scanning alerts · Read", "Contents · Read", "Pull requests · Read", "Actions · Read"];
export const cloudflareTokenPage = "https://dash.cloudflare.com/profile/api-tokens";
/** GitHub fills its form in from the address: the name, a year, and each permission below. */
export const githubTokenPage = "https://github.com/settings/personal-access-tokens/new?name=BoxPilot+audit&expires_in=366&administration=read&vulnerability_alerts=read&secret_scanning_alerts=read&security_events=read&contents=read&pull_requests=read&actions=read";
const googleServiceAccountsPage = "https://console.cloud.google.com/iam-admin/serviceaccounts";
const googleApiKeysApiPage = "https://console.cloud.google.com/apis/library/apikeys.googleapis.com";

/** The service account in a chosen key file, or why the file is not one. The key itself stays in memory until it is sent. */
export function serviceAccountOf(text: string): { email: string } | { problem: string } {
  let data: unknown;
  try { data = JSON.parse(text); } catch { return { problem: "That file is not JSON. Choose the .json key file Google downloaded." }; }
  const fields = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (fields.type !== "service_account") return { problem: "That JSON is not a service account key." };
  if (typeof fields.client_email !== "string" || typeof fields.private_key !== "string") return { problem: "The key file is missing its email or private key." };
  return { email: fields.client_email };
}

const severityWords: Record<Severity, { status: Status; label: string }> = {
  critical: { status: "danger", label: "Critical" },
  high: { status: "danger", label: "High" },
  medium: { status: "warning", label: "Medium" },
  low: { status: "neutral", label: "Low" },
  info: { status: "neutral", label: "Info" },
};
const severityRank: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const sourceName: Record<AuditSource, string> = { cloudflare: "Cloudflare", github: "GitHub", google: "Google Cloud" };

/** Whether a pasted token can be one; the server checks the same, and the service the rest. */
export function tokenProblem(token: string): string | undefined {
  if (!token) return undefined;
  if (/\s/.test(token)) return "A token has no spaces in it; paste just the token";
  if (token.length < 20) return "That is too short to be an API token";
  return undefined;
}

/** "owner/repo" names, one a line or separated by commas; what is not one is said, not dropped. */
export function reposFrom(typed: string): { names: string[]; bad: string[] } {
  const parts = typed.split(/[\s,]+/).map((part) => part.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "")).filter(Boolean);
  const names: string[] = [];
  const bad: string[] = [];
  for (const part of parts) {
    if (/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/.test(part) && !part.includes("..")) { if (!names.includes(part)) names.push(part); } else bad.push(part);
  }
  return { names, bad };
}

function daysUntil(iso: string | null | undefined, clock: number): number | null {
  const at = Date.parse(iso ?? "");
  return Number.isFinite(at) ? Math.floor((at - clock) / 86_400_000) : null;
}

function expiryWords(iso: string | null | undefined, clock: number): { value: string; status: Status } {
  const days = daysUntil(iso, clock);
  if (days === null) return { value: "Never expires", status: "warning" };
  if (days < 0) return { value: "Expired", status: "danger" };
  return { value: `${days} ${days === 1 ? "day" : "days"} left`, status: days <= 3 ? "danger" : days <= 14 ? "warning" : "good" };
}

/**
 * What a failed finding says first: its problem ("Push protection is off"). Checks are named for the
 * state they want, so a run saved before findings carried a problem falls back to the detail ("DNSSEC
 * is disabled."); a repository's alert is named for the problem itself.
 */
const headlineOf = (finding: Pick<Finding, "check" | "title" | "problem" | "detail" | "status">) => (finding.status !== "fail" ? finding.title : finding.problem || (finding.detail && !/-alert$/.test(finding.check) ? finding.detail : finding.title));

const subjectWords = (finding: Pick<Finding, "subject">) => (finding.subject.parent ? `${finding.subject.name} · ${finding.subject.parent}` : finding.subject.name);
const count = (value: number | null | undefined) => (value === null || value === undefined ? "—" : String(value));
const onOff = (value: boolean | null | undefined): { label: string; status: Status } => (value === null || value === undefined ? { label: "Not read", status: "unknown" } : value ? { label: "On", status: "good" } : { label: "Off", status: "warning" });

export interface AuditPageProps {
  csrfToken: string;
  role?: string;
  now?: () => number;
}

const tabIds = ["findings", "cloudflare", "github", "setup"] as const;
type Tab = typeof tabIds[number];

export default function AuditPage({ csrfToken, role = "owner", now = Date.now }: AuditPageProps) {
  const [status, setStatus] = useState<AuditStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "danger" | "warning"; text: string } | null>(null);
  const [tab, setTab] = useUrlParam<Tab>("tab", tabIds, "findings");
  const [open, setOpen] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [saving, setSaving] = useState(false);
  const owner = role === "owner";

  const read = useCallback(async () => {
    if (!owner) return;
    try {
      const body = await readJson<AuditStatus>(await fetch("/api/v1/account-audit"));
      if (!isAuditStatus(body)) throw new Error("The audit came back in a shape this page cannot read.");
      setStatus(body);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The audit could not be read");
    }
  }, [owner]);
  useEffect(() => { void read(); }, [read]);
  useEffect(() => onPageRefresh({ asked: read, job: read }), [read]);
  // A run takes a minute or two: read again until it has finished.
  useEffect(() => {
    if (!status?.running) return undefined;
    const timer = window.setTimeout(() => { void read(); }, 5000);
    return () => window.clearTimeout(timer);
  }, [status, read]);

  const { start, dialog } = useOperation(csrfToken, () => { void read(); });

  const send = useCallback(async <T,>(method: "PUT" | "POST", path: string, body?: unknown): Promise<T> => {
    const response = await fetch(path, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), "X-BoxPilot-CSRF": csrfToken }, body: body === undefined ? undefined : JSON.stringify(body) });
    return readJson<T>(response);
  }, [csrfToken]);

  const runNow = async () => {
    setStarting(true);
    try {
      await send("POST", "/api/v1/account-audit/run");
      setNotice({ tone: "success", text: "The audit is running. It takes a minute or two." });
      await read();
    } catch (caught) {
      setNotice({ tone: "danger", text: caught instanceof Error ? caught.message : "The audit could not be started" });
    } finally {
      setStarting(false);
    }
  };

  const saveSettings = async (patch: Partial<AuditStatus["settings"]>, said: string) => {
    setSaving(true);
    try {
      const saved = await send<AuditStatus["settings"]>("PUT", "/api/v1/account-audit/settings", patch);
      setStatus((current) => (current ? { ...current, settings: saved } : current));
      setNotice({ tone: "success", text: said });
    } catch (caught) {
      setNotice({ tone: "danger", text: caught instanceof Error ? caught.message : "The setting could not be saved" });
    } finally {
      setSaving(false);
    }
  };

  const downloadReport = async (format: "markdown" | "html") => {
    try {
      const body = await readJson<{ report: string | null }>(await fetch(`/api/v1/account-audit/report?format=${format}`));
      if (!body.report) { setNotice({ tone: "warning", text: "There is no run to report yet." }); return; }
      const day = new Date(now()).toISOString().slice(0, 10);
      if (format === "html") saveFile(`audit-${day}.html`, body.report, "text/html");
      else saveFile(`audit-${day}.md`, body.report, "text/markdown");
    } catch (caught) {
      setNotice({ tone: "danger", text: caught instanceof Error ? caught.message : "The report could not be made" });
    }
  };

  const clock = now();
  const latest = status?.latest ?? null;
  const results = useMemo(() => latest?.results ?? [], [latest]);
  const open_ = useMemo(() => results.filter((entry) => entry.status === "fail").sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || a.title.localeCompare(b.title)), [results]);
  const unchecked = useMemo(() => results.filter((entry) => entry.status === "unknown" || entry.status === "unavailable"), [results]);
  const appeared = useMemo(() => new Set(status?.changes?.appeared ?? []), [status]);
  const saved = status?.tokens ?? null;
  const anyToken = Boolean(saved && Object.values(saved).some((entry) => entry?.saved));

  if (!owner) {
    return (
      <div className="audit-page">
        <PageHeader title="Audit" status={{ status: "neutral", label: "Owner only" }} />
        <Notice tone="info" title="Only the owner sees the audit">It lists the owner&apos;s Cloudflare account and repositories in detail, so it is kept to the owner&apos;s account.</Notice>
      </div>
    );
  }

  const worst = open_[0]?.severity ?? null;
  const verdict: { status: Status; label: string } = error && !status ? { status: "unknown", label: "Not read" }
    : !status ? { status: "unknown", label: "Reading…" }
      : status.running && !latest ? { status: "unknown", label: "Running…" }
        : !latest ? { status: "neutral", label: anyToken ? "Not run yet" : "Not set up" }
          : worst ? { status: severityWords[worst].status, label: `${open_.length} to fix` }
            : { status: "good", label: "Nothing to fix" };

  const strip: KeyValueItem[] = status ? [
    ...(["cloudflare", "github"] as const).map((source) => {
      const part = latest?.sources?.[source];
      const has = saved?.[source]?.saved;
      return {
        id: source, label: sourceName[source],
        value: !has ? "No token" : !part ? "Not read yet" : part.ok ? "Read" : "Not read",
        status: (!has ? "neutral" : !part ? "unknown" : part.ok ? "good" : "danger") as Status,
        hint: !has ? <Button variant="ghost" onClick={() => setTab("setup")}>Add a read-only token</Button> : part && !part.ok ? part.message ?? undefined : part ? `${part.requests} reads` : undefined,
      };
    }),
    ...(saved?.google?.saved ? [(() => {
      const part = latest?.sources?.google;
      return { id: "google", label: "Google keys", value: !part ? "Not asked yet" : part.ok ? "Asked" : "Not asked", status: (!part ? "unknown" : part.ok ? "good" : "danger") as Status, hint: part && !part.ok ? part.message ?? undefined : part ? `${part.requests} lookups` : undefined };
    })()] : []),
    { id: "cadence", label: "Runs", value: status.settings.enabled ? `every ${status.settings.everyHours} h` : "Off", mono: status.settings.enabled, status: status.settings.enabled ? undefined : "warning", hint: status.running ? "running now" : status.nextAt && anyToken ? <>next <RelativeTime at={status.nextAt} now={clock} fallback="soon" /></> : undefined },
    { id: "last", label: "Last run", value: latest?.finishedAt ? <RelativeTime at={latest.finishedAt} now={clock} /> : "never", hint: latest?.lastAttempt?.error ? `the last try failed: ${latest.lastAttempt.error}` : undefined },
  ] : [];

  const findingColumns: Array<TableColumn<Finding>> = [
    { id: "severity", header: "Severity", sortValue: (entry) => severityRank[entry.severity], cell: (entry) => <StatusChip status={severityWords[entry.severity].status}>{severityWords[entry.severity].label}</StatusChip> },
    {
      id: "finding", header: "Finding", sortValue: (entry) => entry.title, cell: (entry) => (
        <span className="audit-finding">
          <span className="audit-finding__title">{headlineOf(entry)}{appeared.has(entry.key) && <Tag tone="warning">new</Tag>}</span>
          <span className="audit-finding__about"><Tag>{sourceName[entry.source]}</Tag><code>{subjectWords(entry)}</code></span>
          {entry.fix?.summary && <span className="audit-finding__fix">{entry.fix.summary}</span>}
        </span>
      ),
    },
    { id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "audit-actions-cell", cell: (entry) => <Button variant="ghost" onClick={() => setOpen(entry.key)} aria-label={`How to fix: ${headlineOf(entry)}`}>How to fix</Button> },
  ];

  const opened = open ? results.find((entry) => entry.key === open) ?? null : null;

  return (
    <div className="audit-page">
      <PageHeader
        title="Audit"
        status={verdict}
        meta={latest ? <>
          <b>{latest.counts.critical ?? 0}</b> critical · <b>{latest.counts.high ?? 0}</b> high · <b>{latest.counts.medium ?? 0}</b> medium · <b>{latest.counts.low ?? 0}</b> low · read <RelativeTime at={latest.finishedAt} now={clock} fallback="never" />
        </> : undefined}
        actions={<>
          {latest && <Button variant="ghost" onClick={() => void downloadReport("html")}>Download report</Button>}
          {latest && <Button variant="ghost" onClick={() => void downloadReport("markdown")}>Download as Markdown</Button>}
          <Button variant="primary" disabled={!anyToken || status?.running} busy={starting || Boolean(status?.running)} onClick={() => void runNow()}>Run now</Button>
        </>}
        about={<>
          <p>A read-only check of your Cloudflare account and your GitHub repositories, on a schedule, with the fix for each problem it finds.</p>
          <p>BoxPilot reads with two tokens that can only read, saved on this server for root alone. Nothing here can change Cloudflare, GitHub or this server: a token that can write is refused when it is saved. The results are shown to the owner only, and the agents read them as data through the Audit Advisor. Each fix is made by you, on the page its link opens.</p>
        </>}
      />

      {error && <Notice tone="danger" live title="The audit could not be read" action={<Button onClick={() => void read()}>Try again</Button>}>{error}</Notice>}
      {notice && <Notice tone={notice.tone} live onDismiss={() => setNotice(null)}>{notice.text}</Notice>}
      {latest?.error && <Notice tone="danger" title="The last run read nothing">{latest.error}</Notice>}

      {status && <KeyValue layout="strip" className="audit-strip" items={strip} />}

      {status && (
        <Segmented<Tab>
          label="Audit section"
          value={tab}
          onChange={setTab}
          options={[
            { value: "findings", label: `To fix${open_.length ? ` (${open_.length})` : ""}` },
            { value: "cloudflare", label: "Cloudflare" },
            { value: "github", label: "GitHub" },
            { value: "setup", label: "Setup" },
          ]}
        />
      )}

      {status && tab === "findings" && <>
        <Panel title="To fix" count={open_.length} meta={status.changes?.since ? <>since the run <RelativeTime at={status.changes.since} now={clock} />: <b>{status.changes.appeared.length}</b> new · <b>{status.changes.fixed.length}</b> fixed</> : undefined}>
          <Table
            caption="Open findings, worst first"
            columns={findingColumns}
            rows={open_}
            rowKey={(entry) => entry.key}
            rowStatus={(entry) => (entry.severity === "critical" || entry.severity === "high" ? "danger" : entry.severity === "medium" ? "warning" : undefined)}
            defaultSort={{ column: "severity", direction: "ascending" }}
            stackOnPhone
            empty={!latest
              ? <EmptyState title={anyToken ? "No run yet" : "Not set up yet"} action={anyToken ? <Button onClick={() => void runNow()}>Run now</Button> : <Button onClick={() => setTab("setup")}>Add a read-only token</Button>}>{anyToken ? "The first run starts a few minutes after BoxPilot starts, or now if you ask." : "Save a read-only Cloudflare or GitHub token and BoxPilot audits on the schedule you set."}</EmptyState>
              : <EmptyState title="Nothing to fix">Every check that could be made passed.</EmptyState>}
          />
        </Panel>
        {(status.changes?.fixed.length ?? 0) > 0 && (
          <Panel title="Fixed since the last run" count={status.changes?.fixed.length}>
            <ul className="audit-list">{status.changes?.fixed.map((entry) => <li key={entry.key}><Tag>{sourceName[entry.source]}</Tag> {entry.title} <code>{subjectWords(entry)}</code></li>)}</ul>
          </Panel>
        )}
        {unchecked.length > 0 && (
          <Panel title="Not checked" count={unchecked.length} meta="the token could not read these">
            <ul className="audit-list">{unchecked.map((entry) => <li key={entry.key}><Tag>{sourceName[entry.source]}</Tag> {entry.title} <code>{subjectWords(entry)}</code>{entry.detail ? <span className="audit-dim"> · {entry.detail}</span> : null}</li>)}</ul>
          </Panel>
        )}
      </>}

      {status && tab === "cloudflare" && <CloudflareSection status={status} clock={clock} />}
      {status && tab === "github" && <GithubSection status={status} clock={clock} />}
      {status && tab === "setup" && (
        <SetupSection
          status={status}
          clock={clock}
          saving={saving}
          onSettings={saveSettings}
          onConnect={(source, token) => start({
            operationId: "audit.connect",
            title: source === "google" ? "Save the Google Cloud service account" : `Save the ${sourceName[source]} audit token`,
            parameters: { source, token },
            preview: source === "google" ? <span>Signs the service account in to Google and asks a test question first: it must work, and the API Keys API must be on. Then only the fields the sign-in needs are saved on this server, readable by root only, and never shown again. The audit uses it only to ask Google which project a leaked Google API key is in. The key saved before, if any, stays when the check fails.</span> : <span>Checks the token with {sourceName[source]} first: it must work, and <strong>a token that can change anything is refused</strong>. Then it is saved on this server, readable by root only, and never shown again. Only the audit uses it; no app, agent or request from this page can send it anywhere else. The token saved before, if any, stays when the check fails.</span>,
          })}
          onDisconnect={(source) => start({
            operationId: "audit.disconnect",
            title: `Forget the ${sourceName[source]} audit token`,
            parameters: { source },
            preview: <span>Deletes the saved {sourceName[source]} token from this server. The last results stay until the next run. Revoke the token on {sourceName[source]}&apos;s own page as well when you no longer use it.</span>,
          })}
        />
      )}

      {opened && (
        <Sheet kicker={`${sourceName[opened.source]} · ${severityWords[opened.severity].label}`} title={headlineOf(opened)} side="right" onClose={() => setOpen(null)}>
          <div className="audit-sheet">
            <KeyValue layout="rows" items={[
              { id: "subject", label: opened.subject.kind, value: subjectWords(opened), mono: true },
              { id: "check", label: "Check", value: opened.check, mono: true },
              ...(headlineOf(opened) === opened.title ? [] : [{ id: "expected", label: "Expected", value: opened.title }]),
              ...(opened.detail && headlineOf(opened) !== opened.detail ? [{ id: "detail", label: "What was seen", value: opened.detail }] : []),
            ]} />
            {opened.fix && <>
              <h3 className="audit-sheet__heading">The fix</h3>
              <p className="audit-note">{opened.fix.summary}</p>
              {opened.fix.steps && opened.fix.steps.length > 0 && <ol className="audit-steps">{opened.fix.steps.map((step) => <li key={step}>{step}</li>)}</ol>}
              {opened.fix.link && <p className="audit-note"><a href={opened.fix.link} target="_blank" rel="noreferrer">Open the page where this is changed</a></p>}
              {opened.fix.links && opened.fix.links.some((link) => link.url !== opened.fix?.link) && (
                <ol className="audit-steps" aria-label="Pages on the way">{opened.fix.links.filter((link) => link.url !== opened.fix?.link).map((link) => <li key={link.url}><a href={link.url} target="_blank" rel="noreferrer">{link.label}</a></li>)}</ol>
              )}
            </>}
            <p className="audit-note audit-dim">BoxPilot cannot make this change: the audit&apos;s tokens only read.</p>
          </div>
        </Sheet>
      )}
      {dialog}
    </div>
  );
}

function CloudflareSection({ status, clock }: { status: AuditStatus; clock: number }) {
  const inventory = status.latest?.inventory?.cloudflare ?? null;
  if (!inventory) return <Panel title="Cloudflare"><EmptyState title="Nothing read from Cloudflare">Save a read-only Cloudflare token under Setup, then run the audit.</EmptyState></Panel>;
  const own = inventory.token ? expiryWords(inventory.token.expiresOn, clock) : null;
  const tokens: CloudflareToken[] = [...(inventory.userTokens ?? []), ...inventory.accounts.flatMap((account) => account.tokens ?? [])];
  const zoneColumns: Array<TableColumn<CloudflareZone>> = [
    { id: "name", header: "Domain", sortValue: (zone) => zone.name, cell: (zone) => <span className="audit-finding"><code>{zone.name}</code><span className="audit-dim">{zone.plan ?? ""}{zone.paused ? " · paused" : ""}</span></span> },
    { id: "status", header: "Status", cell: (zone) => <StatusChip status={zone.status === "active" && !zone.paused ? "good" : "warning"}>{zone.paused ? "Paused" : zone.status ?? "unknown"}</StatusChip> },
    { id: "ssl", header: "SSL", cell: (zone) => <code>{zone.ssl ?? "—"}</code> },
    { id: "tls", header: "Min TLS", hideOnPhone: true, cell: (zone) => <code>{zone.minTls ?? "—"}</code> },
    { id: "dnssec", header: "DNSSEC", hideOnPhone: true, cell: (zone) => <code>{zone.dnssec ?? "—"}</code> },
    { id: "ai", header: "AI crawlers", hideOnPhone: true, cell: (zone) => <code>{zone.aiTraining ?? "—"}</code> },
    { id: "records", header: "Records", numeric: true, hideOnPhone: true, cell: (zone) => count(zone.records) },
    { id: "rules", header: "Rules", numeric: true, hideOnPhone: true, cell: (zone) => `${count(zone.customRules?.length)} / ${count(zone.redirects?.length)}` },
  ];
  const workers = inventory.accounts.flatMap((account) => (account.workers ?? []).map((worker) => ({ ...worker, account })));
  const tunnels = inventory.accounts.flatMap((account) => (account.tunnels ?? []).map((tunnel) => ({ ...tunnel, account })));
  return <>
    <KeyValue layout="strip" className="audit-strip" items={[
      { id: "token", label: "Audit token", value: inventory.token?.status ?? "unknown", status: inventory.token?.status === "active" ? "good" : "danger", hint: own?.value },
      { id: "zones", label: "Domains", value: String(inventory.zones.length) },
      { id: "workers", label: "Workers", value: String(workers.length) },
      { id: "tunnels", label: "Tunnels", value: String(tunnels.length) },
      { id: "tokens", label: "API tokens", value: String(tokens.length), hint: `${tokens.filter((token) => token.canWrite).length} can write` },
    ]} />
    <Panel title="Domains" count={inventory.zones.length} meta="rules: custom / redirect">
      <Table caption="Domains on Cloudflare" columns={zoneColumns} rows={inventory.zones} rowKey={(zone) => zone.id} stackOnPhone empty="No domains this token can read." />
    </Panel>
    <Panel title="Workers" count={workers.length}>
      <Table caption="Workers" rows={workers} rowKey={(worker) => `${worker.account.id}/${worker.name}`} stackOnPhone empty="No Workers this token can read." columns={[
        { id: "name", header: "Worker", sortValue: (worker) => worker.name, cell: (worker) => <code>{worker.name}</code> },
        { id: "reach", header: "Reached at", cell: (worker) => <span className="audit-finding">{worker.domains.map((domain) => <code key={domain}>{domain}</code>)}{worker.workersDev && worker.account.workersSubdomain ? <code>{worker.name}.{worker.account.workersSubdomain}.workers.dev</code> : null}{!worker.domains.length && !worker.workersDev ? <span className="audit-dim">no public address</span> : null}</span> },
        { id: "changed", header: "Changed", hideOnPhone: true, sortValue: (worker) => worker.modifiedOn ?? "", cell: (worker) => <RelativeTime at={worker.modifiedOn} now={clock} fallback="—" /> },
        { id: "account", header: "Account", hideOnPhone: true, cell: (worker) => worker.account.name },
      ]} />
    </Panel>
    <Panel title="Tunnels" count={tunnels.length}>
      <Table caption="Cloudflare tunnels" rows={tunnels} rowKey={(tunnel) => tunnel.id} stackOnPhone empty="No tunnels this token can read." columns={[
        { id: "name", header: "Tunnel", cell: (tunnel) => <code>{tunnel.name}</code> },
        { id: "status", header: "Status", cell: (tunnel) => <StatusChip status={tunnel.status === "healthy" ? "good" : tunnel.status === "down" ? "danger" : "warning"}>{tunnel.status}</StatusChip> },
        { id: "connections", header: "Connections", numeric: true, cell: (tunnel) => tunnel.connections },
        { id: "account", header: "Account", hideOnPhone: true, cell: (tunnel) => tunnel.account.name },
      ]} />
    </Panel>
    <Panel title="API tokens" count={tokens.length} meta="names and dates only; no token value is ever read">
      <Table caption="API tokens on the account" rows={tokens} rowKey={(token) => token.id} stackOnPhone empty="This token cannot list the account's tokens." columns={[
        { id: "name", header: "Token", sortValue: (token) => token.name, cell: (token) => <span className="audit-finding"><span>{token.name}</span>{token.id === inventory.token?.id && <Tag tone="info">the audit&apos;s own</Tag>}</span> },
        { id: "status", header: "Status", cell: (token) => <StatusChip status={token.status === "active" ? "good" : "neutral"}>{token.status}</StatusChip> },
        { id: "writes", header: "Can change", cell: (token) => (token.canWrite ? <StatusChip status="warning">Yes</StatusChip> : "Read only") },
        { id: "expires", header: "Expires", sortValue: (token) => token.expiresOn ?? "9999", cell: (token) => { const words = expiryWords(token.expiresOn, clock); return <StatusChip status={words.status}>{words.value}</StatusChip>; } },
        { id: "used", header: "Last used", hideOnPhone: true, cell: (token) => <RelativeTime at={token.lastUsedOn ?? null} now={clock} fallback="never" /> },
      ]} />
    </Panel>
  </>;
}

function GithubSection({ status, clock }: { status: AuditStatus; clock: number }) {
  const inventory = status.latest?.inventory?.github ?? null;
  if (!inventory) return <Panel title="GitHub"><EmptyState title="Nothing read from GitHub">Save a read-only GitHub token under Setup, then run the audit.</EmptyState></Panel>;
  const own = inventory.token ? expiryWords(inventory.token.expiresOn, clock) : null;
  const repos = inventory.repos.filter((repo) => !repo.archived);
  const columns: Array<TableColumn<GithubRepo>> = [
    { id: "name", header: "Repository", sortValue: (repo) => repo.name, cell: (repo) => <span className="audit-finding">{repo.url?.startsWith("https://github.com/") ? <a href={repo.url} target="_blank" rel="noreferrer"><code>{repo.name}</code></a> : <code>{repo.name}</code>}<span className="audit-dim">{repo.private ? "private" : "public"}{repo.fork ? " · fork" : ""}</span></span> },
    { id: "dependabot", header: "Dependabot", cell: (repo) => { const words = onOff(repo.dependabotOn); return <StatusChip status={words.status}>{words.label}</StatusChip>; } },
    { id: "secrets", header: "Secret scanning", hideOnPhone: true, cell: (repo) => { const words = onOff(repo.secretScanning); return <StatusChip status={words.status}>{words.label}</StatusChip>; } },
    { id: "deps", header: "CVEs", numeric: true, sortValue: (repo) => repo.dependencyAlerts ?? -1, cell: (repo) => count(repo.dependencyAlerts) },
    { id: "leaks", header: "Secrets", numeric: true, sortValue: (repo) => repo.secretAlerts ?? -1, cell: (repo) => count(repo.secretAlerts) },
    { id: "code", header: "Code", numeric: true, hideOnPhone: true, sortValue: (repo) => repo.codeAlerts ?? -1, cell: (repo) => count(repo.codeAlerts) },
    { id: "pushed", header: "Pushed", hideOnPhone: true, sortValue: (repo) => repo.pushedAt ?? "", cell: (repo) => <RelativeTime at={repo.pushedAt} now={clock} fallback="—" /> },
  ];
  return <>
    <KeyValue layout="strip" className="audit-strip" items={[
      { id: "token", label: "Audit token", value: inventory.token?.kind === "fine-grained" ? "Fine-grained" : inventory.token?.kind ?? "unknown", hint: inventory.token?.login ?? undefined },
      { id: "expires", label: "Expires", value: own?.value ?? "—", status: own?.status },
      { id: "repos", label: "Repositories", value: String(repos.length), hint: inventory.truncated ? "more than the audit reads; name the ones to read under Setup" : `${inventory.repos.length - repos.length} archived, skipped` },
    ]} />
    <Panel title="Repositories" count={repos.length} meta="open alerts">
      <Table caption="Repositories and their open alerts" columns={columns} rows={repos} rowKey={(repo) => repo.name} rowStatus={(repo) => ((repo.secretAlerts ?? 0) > 0 ? "danger" : (repo.dependencyAlerts ?? 0) > 0 ? "warning" : undefined)} stackOnPhone empty="No repositories this token can read." />
    </Panel>
  </>;
}

interface SetupProps {
  status: AuditStatus;
  clock: number;
  saving: boolean;
  onSettings: (patch: Partial<AuditStatus["settings"]>, said: string) => Promise<void>;
  onConnect: (source: AuditSource, token: string) => void;
  onDisconnect: (source: AuditSource) => void;
}

function SetupSection({ status, clock, saving, onSettings, onConnect, onDisconnect }: SetupProps) {
  const [repos, setRepos] = useState(status.settings.githubRepos.join("\n"));
  const parsed = reposFrom(repos);
  const changed = parsed.names.join("\n") !== status.settings.githubRepos.join("\n");
  return <>
    <Panel title="Schedule" padded>
      <div className="audit-form">
        <Switch checked={status.settings.enabled} disabled={saving} label="Run the audit on a schedule" description="Off: it runs only when you press Run now." onChange={(enabled) => void onSettings({ enabled }, enabled ? "The audit runs on its schedule." : "The audit runs only when you ask.")} />
        <label className="audit-inline">Run every
          <Select aria-label="Run every" disabled={saving} options={status.intervalChoices.map((hours) => ({ value: String(hours), label: hours === 168 ? "week" : `${hours} hours` }))} value={String(status.settings.everyHours)} onValueChange={(value) => void onSettings({ everyHours: Number(value) }, "The schedule is saved.")} />
        </label>
      </div>
    </Panel>
    <TokenPanel
      source="cloudflare"
      saved={status.tokens?.cloudflare ?? null}
      clock={clock}
      onConnect={onConnect}
      onDisconnect={onDisconnect}
      how={<>
        <p className="audit-note">Make a token on <a href={cloudflareTokenPage} target="_blank" rel="noreferrer">Cloudflare&apos;s API tokens page</a>: Create Token, then <strong>Create Custom Token</strong>. Give it these permissions, all <strong>Read</strong>, for your account and All zones:</p>
        <ul className="audit-permissions">{cloudflarePermissions.map((permission) => <li key={permission}>{permission}</li>)}</ul>
        <p className="audit-note">Under Client IP Address Filtering, allow only this server&apos;s public address, and set an end date under TTL. The audit warns two weeks before it ends.</p>
      </>}
    />
    <TokenPanel
      source="github"
      saved={status.tokens?.github ?? null}
      clock={clock}
      onConnect={onConnect}
      onDisconnect={onDisconnect}
      how={<>
        <p className="audit-note">Make a <strong>fine-grained</strong> token on <a href={githubTokenPage} target="_blank" rel="noreferrer">GitHub&apos;s new token page</a> (Settings, Developer settings, Personal access tokens, Fine-grained tokens). The link fills in a year and these permissions; choose the repositories yourself and check that it has:</p>
        <ul className="audit-permissions">{githubPermissions.map((permission) => <li key={permission}>{permission}</li>)}</ul>
        <p className="audit-note">The last three are for <strong>Updates</strong>: what waits in each repository, and whether a website runs its newest commit. Contents lets a token read your code; BoxPilot asks only for the list of files, the newest commit and <code>.github/dependabot.yml</code>. A token you saved before can be given them on <a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noreferrer">GitHub&apos;s list of your tokens</a>, and stays the same.</p>
        <p className="audit-note">Every other permission stays at No access. A classic token with the <code>repo</code> scope is refused, because it can push.</p>
      </>}
    />
    <GooglePanel saved={status.tokens?.google ?? null} clock={clock} onConnect={onConnect} onDisconnect={onDisconnect} />
    <Panel title="Repositories to read" padded>
      <form className="audit-form" onSubmit={(event: FormEvent) => { event.preventDefault(); if (!parsed.bad.length) void onSettings({ githubRepos: parsed.names }, parsed.names.length ? `${parsed.names.length} repositories are read from the next run.` : "Every repository the token can read is read from the next run."); }}>
        <Field label="Repositories" hint="Leave empty to read every repository the token can read. Otherwise one owner/repository a line, up to 100." error={parsed.bad.length ? `Not a repository name: ${parsed.bad.slice(0, 3).join(", ")}` : undefined} optional>
          <Textarea mono rows={4} placeholder={"example-org/web-shop\nexample-org/home-scripts"} value={repos} onValueChange={setRepos} spellCheck={false} />
        </Field>
        <div><Button type="submit" disabled={!changed || parsed.bad.length > 0} busy={saving}>Save the list</Button></div>
      </form>
    </Panel>
  </>;
}

/** Optional: a Google Cloud service account that can only view API keys, so a leaked Google key is looked up with Google. */
function GooglePanel({ saved, clock, onConnect, onDisconnect }: { saved: { saved: boolean; savedAt: string | null } | null; clock: number; onConnect: SetupProps["onConnect"]; onDisconnect: SetupProps["onDisconnect"] }) {
  const [chosen, setChosen] = useState<{ text: string; email: string } | null>(null);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  async function choose(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    setChosen(null);
    if (!file) return;
    if (file.size > 16_000) { setProblem("That file is too large to be a service account key."); return; }
    const text = await file.text();
    const account = serviceAccountOf(text);
    if ("problem" in account) { setProblem(account.problem); return; }
    setProblem(undefined);
    setChosen({ text, email: account.email });
  }
  return (
    <Panel title="Google Cloud (optional)" padded count={saved?.saved ? { status: "good", label: "Saved" } : { status: "neutral", label: "None" }}
      actions={saved?.saved ? <Button risk={riskOf("audit.disconnect")} onClick={() => onDisconnect("google")}>Forget it</Button> : undefined}>
      <p className="audit-note">With this, each Google API key GitHub finds in your repositories is looked up with Google, which says whether it is in one of your projects, someone else&apos;s, or not a real key at all. The key&apos;s value goes to Google for that one question and is never kept. It needs the GitHub token.</p>
      {saved?.saved && <p className="audit-note">A service account key is saved{saved.savedAt ? <>, <RelativeTime at={saved.savedAt} now={clock} /></> : null}. Choose a new file below to replace it.</p>}
      <ol className="audit-permissions">
        <li>On <a href={googleServiceAccountsPage} target="_blank" rel="noreferrer">Google Cloud&apos;s service accounts page</a>, make a service account (for example <code>boxpilot-audit</code>).</li>
        <li>Give it the <strong>API Keys Viewer</strong> role, and nothing else, on every project that has API keys (IAM, Grant access). It can see keys but not change them.</li>
        <li>Turn on the <a href={googleApiKeysApiPage} target="_blank" rel="noreferrer">API Keys API</a> in the service account&apos;s own project.</li>
        <li>On the service account&apos;s Keys tab: Add key, Create new key, JSON. Choose that file here.</li>
      </ol>
      <form className="audit-form" aria-label="Save the Google Cloud service account" onSubmit={(event) => { event.preventDefault(); if (chosen) { onConnect("google", chosen.text); setChosen(null); } }}>
        <Field label="Service account key file" hint={chosen ? `${chosen.email}. Checked with Google first, then saved on this server for root alone.` : "The .json file Google downloaded. It is read in this browser and sent only when you save."} error={problem}>
          <input type="file" accept=".json,application/json" aria-label="Service account key file" onChange={(event) => void choose(event)} />
        </Field>
        <div><Button type="submit" variant="primary" risk={riskOf("audit.connect")} disabled={!chosen}>Check and save</Button></div>
      </form>
    </Panel>
  );
}

function TokenPanel({ source, saved, clock, how, onConnect, onDisconnect }: { source: AuditSource; saved: { saved: boolean; savedAt: string | null } | null; clock: number; how: ReactNode; onConnect: SetupProps["onConnect"]; onDisconnect: SetupProps["onDisconnect"] }) {
  const [token, setToken] = useState("");
  const problem = tokenProblem(token);
  return (
    <Panel title={`${sourceName[source]} token`} padded count={saved?.saved ? { status: "good", label: "Saved" } : { status: "neutral", label: "None" }}
      actions={saved?.saved ? <Button risk={riskOf("audit.disconnect")} onClick={() => onDisconnect(source)}>Forget it</Button> : undefined}>
      {saved?.saved && <p className="audit-note">A read-only token is saved{saved.savedAt ? <>, <RelativeTime at={saved.savedAt} now={clock} /></> : null}. Paste a new one below to replace it.</p>}
      {how}
      <form className="audit-form" aria-label={`Save the ${sourceName[source]} token`} onSubmit={(event) => { event.preventDefault(); if (token && !problem) { onConnect(source, token); setToken(""); } }}>
        <Field label="Read-only token" hint="Checked first, then saved on this server for root alone; never shown again." error={problem}>
          <SecretInput value={token} onValueChange={(value) => setToken(value.trim())} />
        </Field>
        <div><Button type="submit" variant="primary" risk={riskOf("audit.connect")} disabled={!token || Boolean(problem)}>Check and save</Button></div>
      </form>
    </Panel>
  );
}
