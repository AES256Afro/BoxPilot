import { useCallback, useEffect, useMemo, useState } from "react";
import { onPageRefresh } from "../../shell/refresh";
import { useOperation } from "../../shell/ApproveDialog";
import SnapshotFirstButton from "../../SnapshotFirstButton";
import { countOf } from "../../data";
import { inspectOperation } from "../../operations";
import { Button, Checkbox, EmptyState, Field, MetricStrip, MetricTile, Notice, PageHeader, Panel, Table, Tabs, Tag, TextInput, Toolbar, mayStart, type KnownOperation, riskOf, type Status, type TableColumn, useUrlParam } from "../../ui";
import { openView } from "../../activityEvents";
import { useOptionalFacts } from "../../home/facts";
import EverythingTab, { overviewVerdict } from "./EverythingTab";
import type { Need, OverviewReport, OverviewTarget } from "./everything";
import RuntimesTab, { type RuntimesReport } from "./RuntimesTab";
import RunPanel, { useUpdateRun } from "./RunPanel";
import ConnectSheet from "./ConnectSheet";
import SecuritySheet from "./SecuritySheet";
import TokenSheet from "./TokenSheet";
import UpdateSheet, { somethingWaits } from "./UpdateSheet";
import { moveOperation } from "./moves";
import ScheduleTab, { useUpdateWindow, WindowOffer, type OwnSchedule } from "./ScheduleTab";
import "./updates.css";

/*
 * Updates (M33.11), rebuilt in the console on the kit. Facts first: how much is behind, a reboot,
 * and automatic updates, in the header and the strip under it; then the services still running old
 * libraries, when there are any; then a tab each: everything that can be out of date, the hours in
 * which small updates install themselves, the upgradable packages, the runtimes (Node.js, PHP, Python), the common tools, and installing anything else.
 * Every button that runs something carries its tier and goes through the approval dialog, as before.
 */

interface UpgradablePackage { name: string; suite: string; candidate: string; installed: string; architecture: string; source?: string }
interface UpgradableReport {
  upgradable: UpgradablePackage[];
  count: number;
  securityCount: number;
  rebootRequired: boolean;
  needrestartPresent?: boolean;
  servicesNeedingRestart?: string[] | null;
  needrestartCheckedAt?: string | null;
}
interface UnattendedReport { installed: boolean; enabled: boolean }
interface CuratedTool { name: string; installed: boolean; version: string | null }
interface CuratedReport { packages: CuratedTool[] }
const tabIds = ["everything", "schedule", "packages", "runtimes", "tools", "install"] as const;
/** What a schedule of the owner's can update by itself, beside the update window. */
const updating = new Set(["apt.upgrade", "apt.refresh", "app.update", "system.reboot.when-needed"]);
type Tab = (typeof tabIds)[number];

const curatedDescriptions: Record<string, string> = {
  htop: "interactive process viewer", btop: "modern resource monitor", tmux: "terminal multiplexer",
  git: "version control", curl: "HTTP client", wget: "file downloader", jq: "JSON processor",
  ncdu: "disk usage explorer", tree: "directory trees", ripgrep: "fast text search (rg)", zsh: "Z shell",
  unzip: "zip extraction", "net-tools": "ifconfig and netstat", dnsutils: "dig and nslookup",
  iotop: "disk I/O monitor", smartmontools: "disk SMART health", restic: "backup engine",
  "nfs-common": "NFS mounts", "cifs-utils": "SMB/CIFS mounts", smbclient: "lists SMB shares on a NAS", samba: "SMB file server (Storage page)", "nfs-kernel-server": "NFS server (Storage page)", nut: "UPS monitoring (System page)", fail2ban: "SSH brute-force protection (Firewall page)", rclone: "cloud backup mirror (Backups page)", needrestart: "finds services running old libraries",
};

const isSecurity = (item: UpgradablePackage) => /security/i.test(item.suite);
/** What the Runtimes tab's own mark says: something behind or unwell, never a plain "fine". */
function runtimesMark(report: RuntimesReport | null): { status?: Status; statusLabel?: string } {
  const behind = (report?.counts.behind ?? 0) + (report?.tools.counts.behind ?? 0);
  const unknown = (report?.counts.unknown ?? 0) + (report?.tools.counts.unknown ?? 0);
  if (behind) return { status: "warning", statusLabel: `${behind} behind` };
  return unknown ? { status: "unknown", statusLabel: `${unknown} could not be checked` } : {};
}
/** A unit systemctl can restart by name; anything else is refreshed by a reboot. */
const restartable = (unit: string) => /^[A-Za-z0-9:._@\\-]{1,200}\.service$/.test(unit);

export interface UpdatesPageProps {
  csrfToken: string;
  /** Who is signed in: a viewer sees what waits and runs nothing. */
  role?: string;
}

export default function UpdatesPage({ csrfToken, role = "owner" }: UpdatesPageProps) {
  const [report, setReport] = useState<UpgradableReport | null>(null);
  const [unattended, setUnattended] = useState<UnattendedReport | null>(null);
  const [curated, setCurated] = useState<CuratedReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [customPackages, setCustomPackages] = useState("");

  const refresh = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    // A quiet read (a job ended somewhere) changes nothing but the facts: Check again does not spin,
    // and what is on screen, an error included, stays until the answer is in.
    if (!quiet) { setLoading(true); setError(null); }
    try {
      const [upgradable, unattendedResult, curatedResult] = await Promise.all([
        inspectOperation<UpgradableReport>("apt.upgradable.inspect"),
        inspectOperation<UnattendedReport>("apt.unattended.inspect").catch(() => null),
        inspectOperation<CuratedReport>("packages.curated.inspect").catch(() => null),
      ]);
      const result = { ...upgradable.result, upgradable: upgradable.result.upgradable ?? [], count: upgradable.result.count ?? upgradable.result.upgradable?.length ?? 0, securityCount: upgradable.result.securityCount ?? 0 };
      setReport(result);
      setUnattended(unattendedResult?.result && typeof unattendedResult.result.enabled === "boolean" ? unattendedResult.result : null);
      setCurated(curatedResult?.result && Array.isArray(curatedResult.result.packages) ? curatedResult.result : null);
      setSelected((current) => new Set([...current].filter((name) => result.upgradable.some((item) => item.name === name))));
      if (quiet) setError(null);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Could not read available updates");
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  // The runtimes answer by themselves: a package list that cannot be read says nothing about them.
  const [runtimes, setRuntimes] = useState<RuntimesReport | null>(null);
  const [runtimesError, setRuntimesError] = useState<string | null>(null);
  const [readingRuntimes, setReadingRuntimes] = useState(true);
  const readRuntimes = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    if (!quiet) setReadingRuntimes(true);
    try {
      const response = await fetch("/api/v1/runtimes");
      const body = (await response.json().catch(() => ({}))) as RuntimesReport & { error?: string };
      if (!response.ok || !Array.isArray(body.rows)) throw new Error(body.error ?? "The runtimes could not be read");
      setRuntimes(body);
      setRuntimesError(null);
    } catch (requestError) {
      setRuntimesError(requestError instanceof Error ? requestError.message : "The runtimes could not be read");
    } finally {
      if (!quiet) setReadingRuntimes(false);
    }
  }, []);
  useEffect(() => { void readRuntimes(); }, [readRuntimes]);

  // Everything, as one list. The shell counts what is behind on the menu, so it hears this read too.
  const [overview, setOverview] = useState<OverviewReport | null>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [readingOverview, setReadingOverview] = useState(true);
  const accept = useOptionalFacts()?.accept;
  const readOverview = useCallback(async ({ fresh = false, quiet = false }: { fresh?: boolean; quiet?: boolean } = {}) => {
    if (!quiet) setReadingOverview(true);
    try {
      const response = await fetch(`/api/v1/updates/overview${fresh ? "?refresh=1" : ""}`);
      const body = (await response.json().catch(() => ({}))) as OverviewReport & { error?: string };
      if (!response.ok || !Array.isArray(body.groups)) throw new Error(body.error ?? "What is up to date could not be read");
      setOverview(body);
      setOverviewError(null);
      accept?.("behind", { behind: body.counts.behind });
    } catch (requestError) {
      setOverviewError(requestError instanceof Error ? requestError.message : "What is up to date could not be read");
    } finally {
      if (!quiet) setReadingOverview(false);
    }
  }, [accept]);
  useEffect(() => { void readOverview(); }, [readOverview]);
  const updateWindow = useUpdateWindow(csrfToken, useCallback(() => void readOverview({ quiet: true }), [readOverview]));
  const readWindow = updateWindow.read;
  // The repositories and websites are read in the background: the list is asked for again until that is done.
  useEffect(() => {
    if (!overview?.running) return;
    const timer = setTimeout(() => void readOverview({ quiet: true }), 8_000);
    return () => clearTimeout(timer);
  }, [overview, readOverview]);
  const [tab, setTab] = useUrlParam<Tab>("tab", tabIds, "everything");
  const openTarget = ({ view, ...options }: OverviewTarget) => { if (view === "updates") setTab((options.tab as Tab | undefined) ?? "everything"); else openView(view, options); };

  // The bar's Refresh is Check again; a job ending anywhere (Activity, the command bar, a schedule) reads it again quietly.
  // Everything asks Ubuntu, GitHub and nodejs.org anew; the tabs then read what that brought.
  const checkAgain = useCallback(async () => { setLoading(true); await readOverview({ fresh: true }); await Promise.all([refresh(), readRuntimes(), readWindow()]); }, [refresh, readRuntimes, readOverview, readWindow]);
  useEffect(() => onPageRefresh({ asked: checkAgain, job: () => Promise.all([refresh({ quiet: true }), readRuntimes({ quiet: true }), readOverview({ quiet: true }), readWindow()]) }), [checkAgain, refresh, readRuntimes, readOverview, readWindow]);

  const { start, dialog } = useOperation(csrfToken, () => { void refresh(); void readRuntimes(); void readOverview(); });
  const may = (operationId: KnownOperation) => mayStart(role, operationId);
  // "Update everything", or the repositories of one press: a sheet to choose in, then a run the server works through.
  const owner = role === "owner";
  const rereadAll = useCallback(() => { void refresh({ quiet: true }); void readRuntimes({ quiet: true }); void readOverview({ quiet: true }); }, [refresh, readRuntimes, readOverview]);
  const run = useUpdateRun(csrfToken, owner, rereadAll);
  const [choosing, setChoosing] = useState<{ only: string[] | null } | null>(null);
  const [need, setNeed] = useState<Need | null>(null);
  const ask = (what: Need) => { setChoosing(null); setNeed(what); };
  const sourceRows = (overview?.groups ?? []).flatMap((group) => group.rows);
  const installing = Boolean(run.status?.server && !run.status.server.closedAt);
  const works = run.status?.repositories?.open ? run.status.repositories : null;
  const underWay = new Set([...(works?.items ?? []).filter((item) => item.state === "waiting").map((item) => `${item.repository}#${item.number}`), ...(works?.sites ?? []).filter((entry) => entry.state === "waiting").map((entry) => entry.site)]);

  // The reboot night (M59): a schedule that restarts the server only when an update asked for it.
  // undefined: not read (or not the owner's to set); null: there is none.
  const ownsRebootNight = mayStart(role, "system.reboot.when-needed");
  const [rebootNight, setRebootNight] = useState<{ cadence: string; enabled: boolean } | null | undefined>(undefined);
  const [ownSchedules, setOwnSchedules] = useState<OwnSchedule[]>([]);
  const [rebootNightError, setRebootNightError] = useState<string | null>(null);
  const [settingRebootNight, setSettingRebootNight] = useState(false);
  const readRebootNight = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/schedules");
      const body = (await response.json().catch(() => ({}))) as { schedules?: Array<{ id?: string; operationId?: string; title?: string; cadence?: string; enabled?: boolean; parameters?: { subject?: string } }> };
      if (!response.ok) throw new Error("Could not read the schedules");
      const found = (body.schedules ?? []).find((schedule) => schedule.operationId === "system.reboot.when-needed");
      setOwnSchedules((body.schedules ?? []).filter((schedule) => updating.has(schedule.operationId ?? "")).map((schedule) => ({ id: schedule.id ?? "", operationId: schedule.operationId!, title: schedule.title ?? schedule.operationId!, cadence: schedule.cadence ?? "on a schedule", subject: schedule.parameters?.subject ?? null, enabled: schedule.enabled !== false })));
      setRebootNight(found ? { cadence: found.cadence ?? "on a schedule", enabled: found.enabled !== false } : null);
    } catch {
      setRebootNight(undefined);
    }
  }, []);
  useEffect(() => { if (ownsRebootNight) void readRebootNight(); }, [ownsRebootNight, readRebootNight]);
  const setUpRebootNight = async () => {
    if (settingRebootNight) return;
    setSettingRebootNight(true);
    setRebootNightError(null);
    try {
      const response = await fetch("/api/v1/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken },
        body: JSON.stringify({ operationId: "system.reboot.when-needed", parameters: {}, frequency: "daily", minute: 0, hour: 4, weekday: null }),
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not set up the restart");
      await readRebootNight();
    } catch (requestError) {
      setRebootNightError(requestError instanceof Error ? requestError.message : "Could not set up the restart");
    } finally {
      setSettingRebootNight(false);
    }
  };

  const packages = useMemo(() => report?.upgradable ?? [], [report]);
  const selectedList = useMemo(() => [...selected].sort(), [selected]);
  const toggle = (name: string) => setSelected((current) => { const next = new Set(current); if (next.has(name)) next.delete(name); else next.add(name); return next; });
  const allSelected = packages.length > 0 && packages.every((item) => selected.has(item.name));
  const someSelected = selected.size > 0 && !allSelected;
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(packages.map((item) => item.name)));
  const customList = useMemo(() => customPackages.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean), [customPackages]);

  // What is known about everything, said first. Nothing read yet is unknown, never "up to date".
  const securityCount = report?.securityCount ?? 0;
  const verdict = overviewVerdict(overview, readingOverview);
  const counts = overview?.counts;
  const restarts = report?.servicesNeedingRestart ?? [];
  const toolsInstalled = curated?.packages.filter((tool) => tool.installed).length ?? 0;

  const reboot = () => start({ operationId: "system.reboot", title: "Restart the server", parameters: {}, preview: <span>First stops the apps using BoxPilot's drives and unmounts the drives, saying in the log which let go cleanly, then restarts the server 5 seconds later. Running VMs and containers stop and the apps start again by themselves; reconnect when this server is back.</span> });
  const setAutomatic = (enabled: boolean) => start({
    operationId: "apt.unattended.set",
    title: enabled ? "Turn on automatic updates" : "Turn off automatic updates",
    parameters: { enabled },
    preview: enabled
      ? <span>Security updates install by themselves every night.{unattended?.installed ? "" : " Ubuntu's tool for that is installed first."}</span>
      : <span>Security updates stop installing by themselves. You install them from this page instead.</span>,
  });

  const packageColumns: Array<TableColumn<UpgradablePackage>> = [
    {
      id: "package", header: "Package", sortValue: (item) => item.name, cell: (item) => (
        <span className="updates-package">
          {may("apt.upgrade") && <Checkbox className="updates-check" label={<span className="ui-visually-hidden">Select {item.name}</span>} checked={selected.has(item.name)} onChange={() => toggle(item.name)} />}
          <a className="updates-package__link" href={`https://launchpad.net/ubuntu/+source/${encodeURIComponent(item.source ?? item.name)}/+changelog`} target="_blank" rel="noreferrer" title="Changelog on Launchpad"><code>{item.name}</code></a>
          {isSecurity(item) && <Tag tone="warning" title="A security update">security</Tag>}
        </span>
      ),
    },
    { id: "installed", header: "Installed", hideOnPhone: true, cell: (item) => <span className="updates-version">{item.installed}</span> },
    { id: "candidate", header: "Available", cell: (item) => <span className="updates-version">{item.candidate}</span> },
    { id: "suite", header: "Source", hideOnPhone: true, sortValue: (item) => (isSecurity(item) ? 0 : 1), cell: (item) => <span className="updates-version">{item.suite}</span> },
  ];

  const toolColumns: Array<TableColumn<CuratedTool>> = [
    {
      id: "tool", header: "Tool", sortValue: (tool) => tool.name, cell: (tool) => (
        <span className="updates-tool">
          <code>{tool.name}</code>
          {curatedDescriptions[tool.name] && <span className="updates-tool__what">{curatedDescriptions[tool.name]}</span>}
        </span>
      ),
    },
    { id: "state", header: "State", sortValue: (tool) => (tool.installed ? 0 : 1), cell: (tool) => (tool.installed ? <Tag tone="good">{tool.version ? `installed ${tool.version}` : "installed"}</Tag> : <Tag>not installed</Tag>) },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "updates-actions-cell", cell: (tool) => (
        <span className="updates-actions">
          {tool.installed
            ? may("apt.remove") && <Button risk={riskOf("apt.remove")} aria-label={`Remove ${tool.name}`} onClick={() => start({ operationId: "apt.remove", title: `Remove ${tool.name}`, parameters: { packages: [tool.name] }, preview: <span>Removes {tool.name} ({tool.version}) and anything only it needed.</span> })}>Remove</Button>
            : may("apt.install") && <Button risk={riskOf("apt.install")} aria-label={`Install ${tool.name}`} onClick={() => start({ operationId: "apt.install", title: `Install ${tool.name}`, parameters: { packages: [tool.name] }, preview: <span>Installs {tool.name} from Ubuntu, with what it needs to run and none of the optional extras.</span> })}>Install</Button>}
        </span>
      ),
    },
  ];

  const tabs = [
    { id: "everything" as const, label: "Everything", count: counts ? counts.behind : undefined, status: counts?.behind ? "warning" as const : undefined, statusLabel: counts?.behind ? `${counts.behind} behind` : undefined },
    { id: "schedule" as const, label: "Schedule", count: updateWindow.status ? (updateWindow.status.settings.enabled ? "on" : "off") : undefined },
    { id: "packages" as const, label: "Packages", count: report ? report.count : undefined, status: securityCount ? "warning" as const : undefined, statusLabel: securityCount ? countOf(securityCount, "security update") : undefined },
    { id: "runtimes" as const, label: "Runtimes", count: runtimes ? runtimes.rows.length + runtimes.tools.rows.length : undefined, ...runtimesMark(runtimes) },
    { id: "tools" as const, label: "Common tools", count: curated ? `${toolsInstalled}/${curated.packages.length}` : undefined },
    { id: "install" as const, label: "Install" },
  ];

  return (
    <div className="updates-page">
      {dialog}
      {choosing && overview && (
        <UpdateSheet
          report={overview} only={choosing.only} installing={installing} underWay={underWay} onClose={() => setChoosing(null)}
          onStart={async (request) => { const problem = await run.start(request); if (!problem) { setChoosing(null); setTab("everything"); } return problem; }}
          startRow={(row) => { setChoosing(null); start(moveOperation(row)); }} ask={ask}
        />
      )}
      {(need?.kind === "repository-token" || need?.kind === "website-token") && <TokenSheet place={need.kind === "repository-token" ? "repositories" : "websites"} start={start} onClose={() => setNeed(null)} />}
      {need?.kind === "security" && <SecuritySheet rows={sourceRows} names={need.names} start={start} onClose={() => setNeed(null)} />}
      {need?.kind === "connect" && <ConnectSheet rows={sourceRows.filter((row) => row.connectable && need.sites.includes(row.site ?? ""))} deployer={overview?.deployer === true} start={start} addToken={() => setNeed({ kind: "website-token" })} onClose={() => setNeed(null)} />}
      <PageHeader
        title="Updates"
        status={verdict}
        meta={counts ? <><b>{counts.behind}</b> behind · <b>{counts.held}</b> held back · <b>{counts.unknown}</b> not checked · <b>{counts.current}</b> up to date</> : undefined}
        actions={<>
          <Button variant="ghost" onClick={() => void checkAgain()} busy={(loading && Boolean(report)) || (readingRuntimes && Boolean(runtimes)) || (readingOverview && Boolean(overview))}>Check everything</Button>
          {owner && <Button variant="primary" risk="medium" disabled={!somethingWaits(overview)} title={overview && !somethingWaits(overview) ? "Nothing waits that can be updated from here" : undefined} onClick={() => setChoosing({ only: null })}>Update everything</Button>}
        </>}
        about={<>
          <p>Everything lists what can be out of date on this server: Ubuntu, Docker, Node.js, PHP, Python, BoxPilot and your apps, each with the version it runs, the newest one, and what happens next. "Up to date" is said only when both were read within the day.</p>
          <p>Update everything shows all that waits, and installs what you leave ticked, one after another. Check everything reads Ubuntu's lists, the releases, your repositories and your websites again. Both can be left running.</p>
          <p>The owner also sees their GitHub repositories (what Dependabot found, and whether it looks at all) and their websites on Cloudflare (whether the newest commit is live), once the Audit has its read-only tokens. With a second GitHub token BoxPilot merges the updates there once their checks pass, and with a second Cloudflare token it deploys a website whose newest commit is not live. Each row says what is missing and how to add it.</p>
          <p>Schedule is the update window: the hours in which security updates, patch releases and Node.js install themselves, what waits for you and why, and what the last nights did. It is off until the owner turns it on.</p>
          <p>Packages is what Ubuntu wants to update, and a way to install it: all of it, or the packages you tick. Automatic updates install security fixes every night by themselves.</p>
          <p>Runtimes lists the Node.js, PHP and Python on this server beside their newest releases, and says until when each is supported. BoxPilot's own Node.js is updated there too.</p>
          <p>Common tools installs the packages most servers want with one confirmation; Install takes any other package by name, without its recommends.</p>
        </>}
      />

      <MetricStrip label="Updates, restart and automatic updates" minTile="14rem" className="updates-strip">
        <MetricTile
          label="Behind now"
          value={!counts ? (readingOverview ? "…" : "—") : `${counts.behind} of ${counts.total}`}
          caption={!counts ? (readingOverview ? "Reading everything" : "Not read") : counts.security ? `${countOf(counts.security, "security update")} among them` : counts.unknown ? `${counts.unknown} could not be checked` : counts.behind ? "None is a security update" : "Nothing waits"}
          status={verdict.status}
        />
        <MetricTile
          label="Restart"
          value={!report ? "—" : report.rebootRequired ? "Required" : "Not needed"}
          caption={!report ? (loading ? "Checking for updates" : "Not read") : report.rebootRequired ? "A kernel or core library changed" : "Nothing pending a restart"}
          status={!report ? "unknown" : report.rebootRequired ? "warning" : "good"}
        >
          {report?.rebootRequired && may("system.reboot") && <Button risk={riskOf("system.reboot")} onClick={reboot}>Restart now</Button>}
          {ownsRebootNight && rebootNight !== undefined && (rebootNight
            ? <p className="updates-restart-note">Restarts by itself {rebootNight.cadence} when an update needs it{rebootNight.enabled ? "" : " (the schedule is paused)"}; change it under Automations, Schedules.</p>
            : <Button variant="ghost" busy={settingRebootNight} onClick={() => void setUpRebootNight()}>Restart at 04:00 when needed</Button>)}
          {rebootNightError && <p className="updates-restart-note updates-restart-note--error" role="alert">{rebootNightError}</p>}
        </MetricTile>
        <MetricTile
          label="Automatic updates"
          value={loading && !unattended ? "…" : !unattended ? "—" : unattended.enabled ? "On" : "Off"}
          caption={!unattended ? (loading ? "Reading the setting" : "Could not read the setting") : unattended.enabled ? "Security upgrades install nightly" : "Security upgrades wait for you"}
          status={!unattended ? "unknown" : unattended.enabled ? "good" : "neutral"}
        >
          {unattended && may("apt.unattended.set") && (
            <Button risk={riskOf("apt.unattended.set")} disabled={loading} aria-label={unattended.enabled ? "Turn off automatic updates" : "Turn on automatic updates"} onClick={() => setAutomatic(!unattended.enabled)}>
              {unattended.enabled ? "Turn off" : "Turn on"}
            </Button>
          )}
        </MetricTile>
      </MetricStrip>

      {error && <Notice tone="danger" live title="Available updates could not be read" action={<Button onClick={() => void refresh()}>Try again</Button>}>{error}</Notice>}

      {report?.needrestartPresent && report.servicesNeedingRestart === null && (
        <Notice tone="warning" title="The running-library check did not finish">Check everything to try it once more. The package updates below are still current.</Notice>
      )}

      {restarts.length > 0 && (
        <Panel
          className="updates-restarts"
          title="Running old libraries"
          count={{ status: "warning", label: `${restarts.length} to restart` }}
          meta={report?.needrestartCheckedAt ? `checked ${new Date(report.needrestartCheckedAt).toLocaleString()}` : undefined}
          footer="These kept the pre-upgrade code in memory: restart them when convenient, or restart the server to refresh everything."
        >
          <ul className="updates-restarts__list">
            {restarts.map((unit) => (
              <li key={unit} className="updates-restarts__row">
                <code>{unit}</code>
                {unit === "systemd-manager"
                  ? may("system.manager.reexec") && <Button risk={riskOf("system.manager.reexec")} onClick={() => start({ operationId: "system.manager.reexec", title: "Finish applying system updates", parameters: {}, preview: <span>Starts the system manager again on the updated libraries. It keeps its state, and every service keeps running.</span> })}>Finish applying updates</Button>
                  : !restartable(unit)
                    ? <span className="updates-note">Restart the server to refresh this process.</span>
                    : may("service.action") && <Button risk={riskOf("service.action")} onClick={() => start({ operationId: "service.action", title: `Restart ${unit}`, parameters: { unit, action: "restart" }, preview: <span>Stops and starts {unit.replace(/\.service$/, "")}; anything using it is cut off for a moment.{/^(docker|containerd)(\.service)?$/.test(unit) ? " Every app restarts with it." : ""}</span> })}>Restart {unit.replace(/\.service$/, "")}</Button>}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      <Tabs<Tab> label="Updates" value={tab} onChange={setTab} tabs={tabs} className="updates-tabs">
        {(current) => (
          current === "schedule" ? (
            <ScheduleTab window={updateWindow} report={overview} loading={readingOverview} owner={owner} writer={overview?.writer === true} addToken={() => setNeed({ kind: "repository-token" })} schedules={ownSchedules} open={openTarget} />
          ) : current === "everything" ? (
            <EverythingTab offer={owner ? <><RunPanel run={run} now={Date.now()} startOperation={start} /><WindowOffer report={overview} window={updateWindow} open={() => setTab("schedule")} /></> : null} role={role} start={start} choose={(only) => setChoosing({ only })} ask={ask} report={overview} error={overviewError} loading={readingOverview} retry={() => void readOverview()} open={openTarget} csrfToken={csrfToken} reread={() => void readOverview({ quiet: true })} />
          ) : current === "packages" ? (
            <Panel className="updates-packages" title="Upgradable" count={report ? report.count : undefined} meta={report ? `${securityCount} security · ${selectedList.length} selected` : undefined}>
              {(may("apt.upgrade") || may("apt.refresh")) && (
                <Toolbar
                  label="Upgradable packages"
                  className="updates-toolbar"
                  filters={may("apt.upgrade") ? <Checkbox label={<>Select all<span className="ui-visually-hidden"> packages</span></>} checked={allSelected} indeterminate={someSelected} disabled={packages.length === 0} onChange={toggleAll} /> : undefined}
                  actions={<>
                    {may("apt.refresh") && <Button risk={riskOf("apt.refresh")} disabled={loading} onClick={() => start({ operationId: "apt.refresh", title: "Refresh package lists", parameters: {}, preview: <span>Asks Ubuntu's mirrors what is new. Installs nothing.</span> })}>Refresh lists</Button>}
                    {may("storage.lvm.snapshot.create") && <SnapshotFirstButton start={start} />}
                    {may("apt.upgrade") && <Button risk={riskOf("apt.upgrade")} disabled={selectedList.length === 0} onClick={() => start({ operationId: "apt.upgrade", title: `Upgrade ${countOf(selectedList.length, "selected package")}`, parameters: { packages: selectedList }, preview: <span>{selectedList.join(", ")}</span> })}>Upgrade selected ({selectedList.length})</Button>}
                    {may("apt.upgrade") && <Button variant="primary" risk={riskOf("apt.upgrade")} disabled={loading || !report?.count} onClick={() => start({ operationId: "apt.upgrade", title: "Install all updates", parameters: {}, preview: <span>Installs {report?.count === 1 ? "the 1 waiting update" : `all ${report?.count ?? 0} waiting updates`}, after asking Ubuntu for the newest list.</span> })}>Install all updates</Button>}
                  </>}
                />
              )}
              <Table
                caption="Upgradable packages"
                columns={packageColumns}
                rows={packages}
                rowKey={(item) => item.name}
                rowStatus={(item) => (isSecurity(item) ? "warning" : undefined)}
                empty={!report
                  ? (loading ? "Checking for updates…" : "The updates could not be read.")
                  : <EmptyState title="Everything is up to date">Refresh lists asks Ubuntu's mirrors again.</EmptyState>}
              />
            </Panel>
          ) : current === "runtimes" ? (
            <RuntimesTab report={runtimes} error={runtimesError} loading={readingRuntimes} may={may} start={start} retry={() => void readRuntimes()} />
          ) : current === "tools" ? (
            <Panel className="updates-tools" title="Common tools" count={curated ? `${toolsInstalled} of ${curated.packages.length} installed` : undefined}>
              <Table
                caption="Common tools"
                columns={toolColumns}
                rows={curated?.packages ?? []}
                rowKey={(tool) => tool.name}
                empty={loading && !curated ? "Reading which tools are installed…" : "The list of common tools could not be read."}
              />
            </Panel>
          ) : (
            <Panel padded className="updates-install" title="Install packages">
              <Field label="Package names" hint="Any Ubuntu package, installed without its recommends. Separate names with spaces or commas.">
                <TextInput mono placeholder="htop git tmux" value={customPackages} onValueChange={setCustomPackages} autoCapitalize="off" spellCheck={false} />
              </Field>
              <div className="updates-install__actions">
                {may("apt.install") && <Button variant="primary" risk={riskOf("apt.install")} disabled={customList.length === 0} onClick={() => start({ operationId: "apt.install", title: `Install ${customList.join(", ")}`, parameters: { packages: customList }, preview: <span>Installs {customList.join(", ")} from Ubuntu, with what {customList.length === 1 ? "it needs" : "they need"} to run and none of the optional extras.</span> })}>Install</Button>}
                {may("apt.remove") && <Button risk={riskOf("apt.remove")} disabled={customList.length === 0} onClick={() => start({ operationId: "apt.remove", title: `Remove ${customList.join(", ")}`, parameters: { packages: customList }, preview: <span>Removes the packages and anything only they needed. Configuration files are kept.</span> })}>Remove</Button>}
                {may("apt.autoremove") && <Button risk={riskOf("apt.autoremove")} onClick={() => start({ operationId: "apt.autoremove", title: "Remove unused packages", parameters: {}, preview: <span>Removes packages nothing needs any more, with their settings.</span> })}>Remove unused packages</Button>}
              </div>
              {!may("apt.install") && <p className="updates-note">Installing and removing packages needs an operator.</p>}
            </Panel>
          )
        )}
      </Tabs>
    </div>
  );
}
