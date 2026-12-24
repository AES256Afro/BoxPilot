import { useCallback, useEffect, useMemo, useState } from "react";
import { onPageRefresh } from "../../shell/refresh";
import { useOperation } from "../../shell/ApproveDialog";
import SnapshotFirstButton from "../../SnapshotFirstButton";
import { countOf } from "../../data";
import { inspectOperation } from "../../operations";
import { Button, Checkbox, EmptyState, Field, MetricStrip, MetricTile, Notice, PageHeader, Panel, Table, Tabs, Tag, TextInput, Toolbar, mayStart, type KnownOperation, riskOf, type Status, type TableColumn } from "../../ui";
import RuntimesTab, { type RuntimesReport } from "./RuntimesTab";
import "./updates.css";

/*
 * Updates and packages (M33.11), rebuilt in the console on the kit. Facts first: whether anything
 * waits, a reboot, and automatic updates, in the header and the strip under it; then the services
 * still running old libraries, when there are any; then the three jobs the page does, one tab
 * each: the upgradable packages, the runtimes (Node.js, PHP, Python), the common tools, and
 * installing anything else. Every button
 * that runs something carries its tier and goes through the approval dialog, as before.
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
type Tab = "packages" | "runtimes" | "tools" | "install";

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
  const behind = report?.counts.behind ?? 0;
  const unknown = report?.counts.unknown ?? 0;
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
  const readRuntimes = useCallback(async ({ fresh = false }: { fresh?: boolean } = {}) => {
    setReadingRuntimes(true);
    try {
      const response = await fetch(`/api/v1/runtimes${fresh ? "?refresh=1" : ""}`);
      const body = (await response.json().catch(() => ({}))) as RuntimesReport & { error?: string };
      if (!response.ok || !Array.isArray(body.rows)) throw new Error(body.error ?? "The runtimes could not be read");
      setRuntimes(body);
      setRuntimesError(null);
    } catch (requestError) {
      setRuntimesError(requestError instanceof Error ? requestError.message : "The runtimes could not be read");
    } finally {
      setReadingRuntimes(false);
    }
  }, []);
  useEffect(() => { void readRuntimes(); }, [readRuntimes]);

  // The bar's Refresh is Check again; a job ending anywhere (Activity, the command bar, a schedule) reads it again quietly.
  const checkAgain = useCallback(() => Promise.all([refresh(), readRuntimes({ fresh: true })]), [refresh, readRuntimes]);
  useEffect(() => onPageRefresh({ asked: checkAgain, job: () => Promise.all([refresh({ quiet: true }), readRuntimes()]) }), [checkAgain, refresh, readRuntimes]);

  const { start, dialog } = useOperation(csrfToken, () => { void refresh(); void readRuntimes(); });
  const may = (operationId: KnownOperation) => mayStart(role, operationId);

  // The reboot night (M59): a schedule that restarts the server only when an update asked for it.
  // undefined: not read (or not the owner's to set); null: there is none.
  const ownsRebootNight = mayStart(role, "system.reboot.when-needed");
  const [rebootNight, setRebootNight] = useState<{ cadence: string; enabled: boolean } | null | undefined>(undefined);
  const [rebootNightError, setRebootNightError] = useState<string | null>(null);
  const [settingRebootNight, setSettingRebootNight] = useState(false);
  const readRebootNight = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/schedules");
      const body = (await response.json().catch(() => ({}))) as { schedules?: Array<{ operationId?: string; cadence?: string; enabled?: boolean }> };
      if (!response.ok) throw new Error("Could not read the schedules");
      const found = (body.schedules ?? []).find((schedule) => schedule.operationId === "system.reboot.when-needed");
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

  // What is known about updates, said first. Nothing read yet is unknown, never "up to date".
  const securityCount = report?.securityCount ?? 0;
  const verdict: { status: Status; label: string } = !report
    ? { status: "unknown", label: loading ? "Checking…" : "Not read" }
    : report.count === 0 ? { status: "good", label: "Up to date" }
      : securityCount > 0 ? { status: "warning", label: countOf(securityCount, "security update") }
        : { status: "neutral", label: `${report.count} waiting` };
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
    { id: "packages" as const, label: "Packages", count: report ? report.count : undefined, status: securityCount ? "warning" as const : undefined, statusLabel: securityCount ? countOf(securityCount, "security update") : undefined },
    { id: "runtimes" as const, label: "Runtimes", count: runtimes ? runtimes.rows.length : undefined, ...runtimesMark(runtimes) },
    { id: "tools" as const, label: "Common tools", count: curated ? `${toolsInstalled}/${curated.packages.length}` : undefined },
    { id: "install" as const, label: "Install" },
  ];

  return (
    <div className="updates-page">
      {dialog}
      <PageHeader
        title="Updates"
        status={verdict}
        meta={report ? <><b>{report.count}</b> upgradable · <b>{securityCount}</b> security · restart <b>{report.rebootRequired ? "required" : "not needed"}</b>{unattended ? <> · automatic updates <b>{unattended.enabled ? "on" : "off"}</b></> : null}</> : undefined}
        actions={<Button variant="ghost" onClick={() => void checkAgain()} busy={(loading && Boolean(report)) || (readingRuntimes && Boolean(runtimes))}>Check again</Button>}
        about={<>
          <p>What Ubuntu wants to update, and a way to install it: all of it, or the packages you tick. Automatic updates install security fixes every night by themselves.</p>
          <p>Runtimes lists the Node.js, PHP and Python on this server beside their newest releases, and says until when each is supported. BoxPilot's own Node.js is updated there too.</p>
          <p>Common tools installs the packages most servers want with one confirmation; Install takes any other package by name, without its recommends.</p>
        </>}
      />

      <MetricStrip label="Updates, restart and automatic updates" minTile="14rem" className="updates-strip">
        <MetricTile
          label="Available updates"
          value={loading && !report ? "…" : report?.count ?? "—"}
          caption={!report ? (loading ? "Checking for updates" : "Not read") : securityCount ? `${securityCount} security` : "packages"}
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
        <Notice tone="warning" title="The running-library check did not finish">Check again to try it once more. The package updates below are still current.</Notice>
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

      <Tabs<Tab> label="Updates and packages" urlParam="tab" tabs={tabs} className="updates-tabs">
        {(tab) => (
          tab === "packages" ? (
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
          ) : tab === "runtimes" ? (
            <RuntimesTab report={runtimes} error={runtimesError} loading={readingRuntimes} may={may} start={start} retry={() => void readRuntimes()} />
          ) : tab === "tools" ? (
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
