import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { onPageRefresh } from "../../shell/refresh";
import { readJson } from "../../http";
import { formatBytes } from "../../formatBytes";
import { Button, EmptyState, Field, KeyValue, Notice, PageHeader, Panel, RelativeTime, Select, Sheet, Sparkline, StatusChip, Switch, Table, Tag, TextInput, type KeyValueItem, type Status, type TableColumn } from "../../ui";
import { isTrafficStatus, type Site, type Trend, type TrafficStatus } from "./types";
import "./traffic.css";

/*
 * Site traffic: how much each of the owner's websites is used, as Cloudflare saw it in front of the
 * site, wherever the site runs. Visitors, page views, data moved, where people come from, which
 * pages they open, and whether yesterday was busier than the site's normal day. It only reads, with
 * the Cloudflare token BoxPilot keeps for the tunnel. Owner only, like the account it maps.
 */

const trendWords: Record<Trend, { status: Status; label: string }> = {
  busier: { status: "warning", label: "Busier than usual" },
  quieter: { status: "neutral", label: "Quieter than usual" },
  normal: { status: "good", label: "Usual" },
  new: { status: "neutral", label: "Learning its normal" },
};

const whole = new Intl.NumberFormat("en-US");
export const countText = (value: number | null | undefined) => (value === null || value === undefined ? "—" : whole.format(Math.round(value)));
/** "1,234 of them yours" under a last-day figure, when the owner's own addresses were read. */
const yoursWords = (own: { requests: number } | null | undefined) => (own && own.requests > 0 ? `${countText(own.requests)} of them yours` : null);
const addressList = (text: string) => text.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
const domainsWord = (count: number) => `${count} ${count === 1 ? "domain" : "domains"} with no website`;
const share = (value: number | null | undefined) => (value === null || value === undefined ? "—" : `${Math.round(value * 100)}%`);
const regionNames = typeof Intl.DisplayNames === "function" ? new Intl.DisplayNames(["en"], { type: "region" }) : null;
/** Cloudflare names a country by its two-letter code; "XX" and "T1" are its own for unknown and Tor. */
export function countryName(code: string): string {
  if (code === "XX" || code === "Unknown") return "Unknown";
  if (code === "T1") return "Tor";
  try { return regionNames?.of(code) ?? code; } catch { return code; }
}

/** One line on how yesterday compares with the site's usual day. */
export function comparedWords(site: Pick<Site, "baseline" | "yesterday" | "ratio">): string {
  if (!site.baseline) return "not enough days yet";
  if (!site.yesterday) return `usually ${countText(site.baseline.visitors)} a day`;
  if (site.ratio === null) return `${countText(site.yesterday.visitors)} yesterday, usually none`;
  return `${countText(site.yesterday.visitors)} yesterday, usually ${countText(site.baseline.visitors)} (${site.ratio >= 1 ? `${site.ratio}×` : `${Math.round(site.ratio * 100)}%`})`;
}

export interface TrafficPageProps {
  csrfToken: string;
  role?: string;
  now?: () => number;
}

export default function TrafficPage({ csrfToken, role = "owner", now = Date.now }: TrafficPageProps) {
  const [status, setStatus] = useState<TrafficStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [starting, setStarting] = useState(false);
  const [saving, setSaving] = useState(false);
  const owner = role === "owner";

  const read = useCallback(async () => {
    if (!owner) return;
    try {
      const body = await readJson<TrafficStatus>(await fetch("/api/v1/site-traffic"));
      if (!isTrafficStatus(body)) throw new Error("Site traffic came back in a shape this page cannot read.");
      setStatus(body);
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Site traffic could not be read");
    }
  }, [owner]);
  useEffect(() => { void read(); }, [read]);
  useEffect(() => onPageRefresh({ asked: read, job: read }), [read]);
  useEffect(() => {
    if (!status?.running) return undefined;
    const timer = window.setTimeout(() => { void read(); }, 5000);
    return () => window.clearTimeout(timer);
  }, [status, read]);

  const send = useCallback(async <T,>(method: "PUT" | "POST", path: string, body?: unknown): Promise<T> => {
    const response = await fetch(path, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), "X-BoxPilot-CSRF": csrfToken }, body: body === undefined ? undefined : JSON.stringify(body) });
    return readJson<T>(response);
  }, [csrfToken]);

  const readNow = async () => {
    setStarting(true);
    try {
      await send("POST", "/api/v1/site-traffic/run");
      setNotice({ tone: "success", text: "Reading every site's traffic from Cloudflare. The first read covers a year and takes a few minutes." });
      await read();
    } catch (caught) {
      setNotice({ tone: "danger", text: caught instanceof Error ? caught.message : "The read could not be started" });
    } finally {
      setStarting(false);
    }
  };

  const saveSettings = async (patch: Partial<TrafficStatus["settings"]>) => {
    setSaving(true);
    try {
      const saved = await send<TrafficStatus["settings"]>("PUT", "/api/v1/site-traffic/settings", patch);
      setStatus((current) => (current ? { ...current, settings: saved } : current));
      setNotice({ tone: "success", text: Object.hasOwn(patch, "ownAddresses")
        ? (saved.ownAddresses.length ? `Your ${saved.ownAddresses.length === 1 ? "address is" : "addresses are"} counted apart from the next read.` : "No address is counted apart.")
        : saved.enabled ? `Traffic is read every ${saved.everyHours} hours.` : "Traffic is read only when you ask." });
    } catch (caught) {
      setNotice({ tone: "danger", text: caught instanceof Error ? caught.message : "The schedule could not be saved" });
    } finally {
      setSaving(false);
    }
  };

  const sites = useMemo(() => status?.sites ?? [], [status]);
  const shown = useMemo(() => (showAll ? sites : sites.filter((site) => site.hasWebsite)), [sites, showAll]);
  const hidden = sites.length - sites.filter((site) => site.hasWebsite).length;
  const clock = now();

  if (!owner) {
    return (
      <div className="traffic-page">
        <PageHeader title="Site traffic" status={{ status: "neutral", label: "Owner only" }} />
        <Notice tone="info" title="Only the owner sees site traffic">It lists every domain on the owner&apos;s Cloudflare account, so it is kept to the owner&apos;s account.</Notice>
      </div>
    );
  }

  const lastRun = status?.lastRun ?? null;
  const needsPermission = lastRun?.needsPermission ?? lastRun?.lastAttempt?.needsPermission ?? null;
  const busier = status?.totals.busier ?? [];
  const verdict: { status: Status; label: string } = error && !status ? { status: "unknown", label: "Not read" }
    : !status ? { status: "unknown", label: "Reading…" }
      : needsPermission && !sites.length ? { status: "warning", label: "Needs a permission" }
        : !lastRun ? { status: "neutral", label: status.running ? "First read…" : "Not read yet" }
          : busier.length ? { status: "warning", label: `${busier.length} busier than usual` }
            : { status: "good", label: "Usual traffic" };

  const totals = status?.totals;
  const strip: KeyValueItem[] = totals && lastRun ? [
    { id: "sites", label: "Websites", value: countText(totals.sites), mono: true, hint: hidden ? domainsWord(hidden) : undefined },
    { id: "visitors", label: "Visitors a day", value: countText(totals.last30.visitorsPerDay), mono: true, hint: "all sites, 30-day average" },
    { id: "views", label: "Page views", value: countText(totals.last30.pageViews), mono: true, hint: "last 30 days" },
    { id: "data", label: "Data sent", value: formatBytes(totals.last30.bytes), mono: true, hint: "last 30 days" },
    { id: "day", label: "Requests", value: countText(totals.lastDay.requests), mono: true, hint: [`last 24 hours · ${formatBytes(totals.lastDay.bytes)}`, yoursWords(totals.own)].filter(Boolean).join(" · ") },
    { id: "read", label: "Read", value: lastRun.finishedAt ? <RelativeTime at={lastRun.finishedAt} now={clock} /> : "never", hint: status?.settings.enabled ? `every ${status.settings.everyHours} h` : "only when asked" },
  ] : [];

  const columns: Array<TableColumn<Site>> = [
    {
      id: "site", header: "Site", sortValue: (site) => site.name, cell: (site) => (
        <span className="traffic-site">
          <span className="traffic-site__name">{site.name}</span>
          <span className="traffic-site__about">
            {site.hosting && <Tag>{site.hosting.label}</Tag>}
            {site.error ? <StatusChip status="danger">Not read</StatusChip> : site.hasWebsite && <StatusChip status={trendWords[site.trend].status}>{trendWords[site.trend].label}</StatusChip>}
          </span>
        </span>
      ),
    },
    { id: "visitors", header: "Visitors a day", numeric: true, sortValue: (site) => site.last30.visitorsPerDay, cell: (site) => <span className="traffic-figure"><Sparkline values={site.daily.map((day) => day.visitors)} floor={4} />{countText(site.last30.visitorsPerDay)}</span> },
    { id: "yesterday", header: "Yesterday", hideOnPhone: true, sortValue: (site) => site.ratio ?? -1, cell: (site) => <span className="traffic-dim">{comparedWords(site)}</span> },
    { id: "views", header: "Page views, 30 days", numeric: true, sortValue: (site) => site.last30.pageViews, cell: (site) => countText(site.last30.pageViews) },
    { id: "data", header: "Data, 30 days", numeric: true, sortValue: (site) => site.last30.bytes, cell: (site) => formatBytes(site.last30.bytes) },
    { id: "cached", header: "From cache", numeric: true, hideOnPhone: true, sortValue: (site) => site.last30.cachedShare ?? -1, cell: (site) => share(site.last30.cachedShare) },
    { id: "day", header: "Requests, 24 h", numeric: true, hideOnPhone: true, sortValue: (site) => site.lastDay.requests, cell: (site) => <span className="traffic-figure--stack">{countText(site.lastDay.requests)}{yoursWords(site.own) && <span className="traffic-dim">{yoursWords(site.own)}</span>}</span> },
    { id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "traffic-actions-cell", cell: (site) => <Button variant="ghost" onClick={() => setOpen(site.id)} aria-label={`Details for ${site.name}`}>Details</Button> },
  ];

  const opened = open ? sites.find((site) => site.id === open) ?? null : null;

  return (
    <div className="traffic-page">
      <PageHeader
        title="Site traffic"
        status={verdict}
        meta={totals && lastRun ? <><b>{countText(totals.sites)}</b> sites · <b>{countText(totals.last30.visitorsPerDay)}</b> visitors a day · <b>{formatBytes(totals.last30.bytes)}</b> in 30 days</> : undefined}
        actions={<Button variant="primary" disabled={status?.running} busy={starting || Boolean(status?.running)} onClick={() => void readNow()}>Read now</Button>}
        about={<>
          <p>How much each of your websites is used, as Cloudflare saw it in front of the site: visitors, page views, data sent, where people come from and which pages they open. It covers every domain on your Cloudflare account, whether the site runs on this server, a Worker or Pages.</p>
          <p>Each site&apos;s usual day is the median of the four weeks before yesterday; a day with twice its usual visitors is called busier. Cloudflare counts a visitor once a day per address, and a visit from a bot it does not know counts too. Nothing here changes Cloudflare.</p>
        </>}
      />

      {error && <Notice tone="danger" live title="Site traffic could not be read" action={<Button onClick={() => void read()}>Try again</Button>}>{error}</Notice>}
      {notice && <Notice tone={notice.tone} live onDismiss={() => setNotice(null)}>{notice.text}</Notice>}
      {status && needsPermission && <PermissionNotice permission={needsPermission} tokenPage={status.tokenPage} />}
      {status && !needsPermission && lastRun?.error && <Notice tone="danger" title="The last read failed">{lastRun.error}</Notice>}
      {status && !needsPermission && lastRun?.lastAttempt?.error && <Notice tone="warning" title="The latest read failed; these figures are from the one before">{lastRun.lastAttempt.error}</Notice>}
      {busier.length > 0 && <Notice tone="warning" title="Busier than usual yesterday">{busier.join(", ")}. Open a site&apos;s details for where the visitors came from and which pages they opened.</Notice>}

      {strip.length > 0 && <KeyValue layout="strip" className="traffic-strip" items={strip} />}

      {status && (
        <Panel
          title="Sites"
          count={shown.length}
          meta={hidden ? <label className="traffic-inline"><input type="checkbox" checked={showAll} onChange={(event) => setShowAll(event.target.checked)} /> show {domainsWord(hidden)}</label> : undefined}
        >
          <Table
            caption="Every website's traffic, busiest first"
            columns={columns}
            rows={shown}
            rowKey={(site) => site.id}
            rowStatus={(site) => (site.error ? "danger" : site.trend === "busier" ? "warning" : undefined)}
            defaultSort={{ column: "visitors", direction: "descending" }}
            stackOnPhone
            empty={<EmptyState title={status.running ? "Reading…" : "No traffic read yet"} action={status.running ? undefined : <Button onClick={() => void readNow()}>Read now</Button>}>
              {status.running ? "The first read covers a year for every domain and takes a few minutes." : "BoxPilot reads every domain on your Cloudflare account a few minutes after it starts, then on the schedule below."}
            </EmptyState>}
          />
        </Panel>
      )}

      {status && (
        <Panel title="Reading">
          <div className="traffic-form">
            <Switch checked={status.settings.enabled} disabled={saving} label="Read traffic on a schedule" description="Off: it is read only when you press Read now." onChange={(enabled) => void saveSettings({ enabled })} />
            <label className="traffic-inline">Every
              <Select aria-label="Read every" disabled={saving} options={status.intervalChoices.map((hours) => ({ value: String(hours), label: `${hours} hours` }))} value={String(status.settings.everyHours)} onValueChange={(value) => void saveSettings({ everyHours: Number(value) })} />
            </label>
            <OwnAddresses key={status.settings.ownAddresses.join()} saved={status.settings.ownAddresses} disabled={saving} onSave={(ownAddresses) => void saveSettings({ ownAddresses })} />
            <p className="traffic-note">Reads use the Cloudflare API token saved for the tunnel, which needs <code>{status.permission}</code> as well. {status.nextAt && status.settings.enabled ? <>Next read <RelativeTime at={status.nextAt} now={clock} fallback="soon" />.</> : null}</p>
          </div>
        </Panel>
      )}

      {opened && <SiteSheet site={opened} onClose={() => setOpen(null)} />}
    </div>
  );
}

function PermissionNotice({ permission, tokenPage }: { permission: string; tokenPage: string }) {
  return (
    <Notice tone="warning" title="The Cloudflare token cannot read traffic yet">
      <ol className="traffic-steps">
        <li>Open <a href={tokenPage} target="_blank" rel="noreferrer">Cloudflare&apos;s API tokens page</a> and edit the token BoxPilot uses for the tunnel.</li>
        <li>Add a permission: <code>{permission}</code>, for all zones (or each domain you want counted).</li>
        <li>Save. The token stays the same, so nothing is pasted into BoxPilot again. Then press Read now.</li>
      </ol>
    </Notice>
  );
}

function ListPanel<Row>({ title, rows, empty, cell }: { title: string; rows: Row[] | null; empty: string; cell: (row: Row) => ReactNode }) {
  return (
    <section className="traffic-list">
      <h3 className="traffic-list__title">{title}</h3>
      {rows && rows.length ? <ul>{rows.map((row, index) => <li key={index}>{cell(row)}</li>)}</ul> : <p className="traffic-dim">{empty}</p>}
    </section>
  );
}

/**
 * The owner's own public addresses, so their own use of the last day is shown apart. Keyed by the saved
 * list: a re-read that brings the same one leaves what is being typed alone.
 */
function OwnAddresses({ saved, disabled, onSave }: { saved: string[]; disabled: boolean; onSave: (addresses: string[]) => void }) {
  const [text, setText] = useState(saved.join(", "));
  const changed = addressList(text).join(",") !== saved.join(",");
  return (
    <div className="traffic-own">
      <Field label="Your own addresses" hint={<>Your home connection&apos;s public address (find it at <a href="https://ifconfig.me" target="_blank" rel="noreferrer">ifconfig.me</a> from home), comma separated. The last 24 hours then show how many requests were yours. Cloudflare&apos;s daily figures cannot leave an address out, so the 30-day figures still include you.</>}>
        <TextInput mono value={text} placeholder="203.0.113.7" maxLength={600} onValueChange={setText} />
      </Field>
      <Button disabled={disabled || !changed} onClick={() => onSave(addressList(text))}>Save addresses</Button>
    </div>
  );
}

function SiteSheet({ site, onClose }: { site: Site; onClose: () => void }) {
  const countryTotal = site.countries.reduce((total, row) => total + row.requests, 0) || 1;
  const facts: KeyValueItem[] = [
    { id: "served", label: "Served from", value: site.hosting?.label ?? "—" },
    { id: "trend", label: "Yesterday", value: comparedWords(site), status: trendWords[site.trend].status },
    { id: "visitors7", label: "Visitors a day", value: `${countText(site.last7.visitorsPerDay)} (7 days) · ${countText(site.last30.visitorsPerDay)} (30 days)`, mono: true },
    { id: "views", label: "Page views", value: `${countText(site.last7.pageViews)} (7 days) · ${countText(site.last30.pageViews)} (30 days)`, mono: true },
    { id: "requests", label: "Requests", value: `${countText(site.lastDay.requests)} (24 h) · ${countText(site.last30.requests)} (30 days)`, mono: true, hint: [yoursWords(site.own) && `${yoursWords(site.own)} in the last 24 hours`, site.baseline && `usually ${countText(site.baseline.requests)} a day`].filter(Boolean).join(" · ") || undefined },
    { id: "data", label: "Data sent", value: `${formatBytes(site.lastDay.bytes)} (24 h) · ${formatBytes(site.last30.bytes)} (30 days)`, mono: true, hint: `${share(site.last30.cachedBytesShare)} of it from Cloudflare's cache` },
    { id: "threats", label: "Threats stopped", value: countText(site.last30.threats), mono: true, hint: "last 30 days, by Cloudflare" },
  ];
  return (
    <Sheet title={site.name} kicker="Site traffic" onClose={onClose} side="right" size="lg">
      <div className="traffic-sheet">
        {site.error && <Notice tone="danger" title="This site was not read">{site.error}</Notice>}
        <KeyValue layout="rows" items={facts} />
        <div className="traffic-charts">
          <figure><figcaption>Requests, last 24 hours by the hour</figcaption><Sparkline values={site.lastDay.hourly.map((hour) => hour.requests)} /></figure>
          <figure><figcaption>Visitors, last 30 days</figcaption><Sparkline values={site.daily.map((day) => day.visitors)} floor={4} /></figure>
          <figure><figcaption>Visitors a day, by week over the last year</figcaption><Sparkline values={site.weekly.map((week) => week.visitorsPerDay)} floor={4} /></figure>
        </div>
        <div className="traffic-lists">
          <ListPanel title="Where requests come from, 30 days" rows={site.countries} empty="No countries read yet." cell={(row) => <><span>{countryName(row.country)}</span><span className="traffic-dim">{Math.round((row.requests / countryTotal) * 100)}% · {formatBytes(row.bytes)}</span></>} />
          <ListPanel title="Busiest pages, last day" rows={site.paths} empty={site.paths === null ? "Cloudflare did not give the pages this time." : "No pages read yet."} cell={(row) => <><code>{row.path}</code><span className="traffic-dim">{countText(row.requests)} · {formatBytes(row.bytes)}</span></>} />
          <ListPanel title="Browsers, 30 days" rows={site.browsers} empty="No browsers read yet." cell={(row) => <><span>{row.browser}</span><span className="traffic-dim">{countText(row.pageViews)} page views</span></>} />
          <ListPanel title="Answers, 30 days" rows={site.statuses} empty="No answers read yet." cell={(row) => <><code>{row.status}</code><span className="traffic-dim">{countText(row.requests)}</span></>} />
        </div>
        <p className="traffic-note">Page lists come from Cloudflare&apos;s sampled log of the last day, so small counts are estimates. A path such as <code>/.env</code> or <code>/.git/config</code> is a scanner looking for secrets, not a visitor.</p>
      </div>
    </Sheet>
  );
}
