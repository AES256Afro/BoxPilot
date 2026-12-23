import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, errorWords, isNetworkError, readJson } from "./http";
import RuntimeHealth from "./RuntimeHealth";
import PackageRecovery from "./PackageRecovery";
import ControllerDoctor from "./repair/ControllerDoctor";
import ServerRunbook from "./repair/ServerRunbook";
import { ApproveDialog, useOperation } from "./shell/ApproveDialog";
import { onPageRefresh } from "./shell/refresh";
import { useAutoReconnect } from "./AutoReconnect";
import { inspectOperation, type Job as ActivityJob } from "./operations";
import { countOf, type ViewName } from "./data";
import { Button, Notice, PageHeader, Panel, StatusChip, Table, type Status, type TableColumn } from "./ui";
import { mayStart } from "./ui/operationRisk";
import { DriveAutoReconnect } from "./repair/DriveAutoReconnect";
import { FindingCard, severityStatus } from "./repair/FindingCard";
import { fixesOf, scanFrom, type Finding, type RepairScan, type Severity } from "./repair/types";
import { tierOf, useRepairFixes, type BatchEntry } from "./repair/useRepairFixes";
import { clockTime, type ActionCenter, type Job, type Prerequisite, type RecoveryKit } from "./repair/collectors";
import { ActivityPanel } from "./repair/ActivityPanel";
import { ApprovalDesk } from "./repair/ApprovalDesk";
import { Prerequisites } from "./repair/Prerequisites";
import { ProtectionGaps } from "./repair/ProtectionGaps";
import { RebuildChecklist } from "./repair/RebuildChecklist";
import "./repair/repair.css";

/*
 * Repair (M35, "Repair that fixes"): what is wrong on this server, worst first, each with the fix
 * that fixes it. A fix runs through the approval dialog at its own tier, its log streams in the
 * finding's card, and the finding is checked again when it ends: "Fixed", with what changed, or
 * "Still there", with the job's own error and the next step. The low-risk ones can be run in one go,
 * a finding can be set aside with a reason, and a set-aside one comes back when it changes.
 *
 * The page is Ops' Command Center console (ADR-004, M33.7), built from src/ui alone: the verdict
 * first (the kit's PageHeader, its name in the bar, since M33.14), then console panels with small-capital titles, mono figures and a tier on every button.
 * Below the findings are the checks that are not findings - prerequisites, the approval desk, the
 * helper, BoxPilot's own resources, installation and packages, protection gaps, the rebuild
 * checklist, the runbook and Activity, each a panel of its own in src/repair/. Its styles are beside
 * it, in src/repair/repair.css.
 */

/** The managed drive a finding is about when that drive dropped or went read-only: what can be reconnected automatically. */
function droppedDrive(problem: Finding): string | null {
  const drive = problem.id.match(/^(?:stale-mount|read-only-remount):([a-z0-9][a-z0-9-]{0,31})$/)?.[1] ?? null;
  return fixesOf(problem).some((fix) => fix.operationId === "storage.remount") ? drive : null;
}

const groups: Array<{ severity: Severity; title: string; summary: string }> = [
  { severity: "critical", title: "Critical", summary: "Something is failing now: fix these first." },
  { severity: "warning", title: "To fix", summary: "Working, but wrong in a way that will bite." },
  { severity: "info", title: "Suggestions", summary: "Worth doing; nothing is broken." },
];

/** The finding the scan reports when BoxPilot's admin service is not answering (M89): the page's verdict, not one card among many. */
const adminServiceFindingId = "helper.not-answering";
/**
 * The scan's checks that read through the admin service (server/remediations-scan.mjs): every one
 * of them unread is the admin service not answering, or near enough to ask it (canary.verify).
 * The rest are an operator's reads, which a viewer's scan does not make.
 */
const helperChecks = ["Applications", "App backups"];
const operatorHelperChecks = ["File sharing", "USB history", "Unclean unmounts", "Drive filesystems", "Signed releases"];
const noParameters: Record<string, unknown> = {};

/**
 * What the admin service said when asked directly, for the scan it was asked after. "silent" is only
 * the service itself not answering (a helper_* code, or no reply at all); any other refusal (a session
 * that ended, too many requests) is "failed": said in its own words, and no verdict on the service.
 */
interface ServiceProbe { scan: number; state: "asking" | "answered" | "silent" | "failed"; words: string }

/** Whether a failed direct ask means the admin service is not answering, rather than some other refusal. */
function probeSilent(failure: unknown): boolean {
  if (isNetworkError(failure)) return true;
  return failure instanceof ApiError && typeof failure.code === "string" && failure.code.startsWith("helper_");
}

export default function RepairCenter({ csrfToken, role = "owner", onNavigate = () => undefined }: { csrfToken: string; role?: string; onNavigate?: (view: ViewName, options?: { tab?: string }) => void }) {
  const [checks, setChecks] = useState<Prerequisite[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [recoveryKit, setRecoveryKit] = useState<RecoveryKit | null>(null);
  const [actionCenter, setActionCenter] = useState<ActionCenter | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [prerequisiteError, setPrerequisiteError] = useState<string | null>(null);
  const [jobError, setJobError] = useState<string | null>(null);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [scan, setScan] = useState<RepairScan | null>(null);
  // Counts scans read, so the admin service is asked once per scan that could not read through it.
  const [scanCount, setScanCount] = useState(0);
  const [probe, setProbe] = useState<ServiceProbe | null>(null);
  const [showDismissed, setShowDismissed] = useState(false);
  // A job from the Activity panel being approved, or staged again, through the ordinary dialog.
  const [reviewing, setReviewing] = useState<ActivityJob | null>(null);
  const [again, setAgain] = useState<ActivityJob | null>(null);

  /** The problem scan alone: what a fix reads again when it ends. */
  const loadScan = useCallback(async (): Promise<RepairScan | null> => {
    try {
      const parsed = scanFrom(await readJson(await fetch("/api/v1/remediations?fresh=1")));
      setScan(parsed);
      setScanCount((count) => count + 1);
      setScanError(parsed.sourceStatus === "partial" ? `Could not check: ${parsed.unavailableChecks.join(", ") || "some parts of this server"}. Other findings are shown below.` : null);
      return parsed;
    } catch (scanFailure) {
      // A problem sweep that cannot run must not take the page down with it, nor pass for a clean one.
      setScan(null);
      setScanError(errorWords(scanFailure, "The problem scan could not finish."));
      return null;
    }
  }, []);

  /**
   * Everything read again. `quiet` is the read a job ending asks for (src/shell/refresh.ts): no busy
   * button, and nothing shown is cleared first, so a notice does not flicker off and back on; each
   * part's words change only when that part reads differently.
   */
  const refresh = useCallback(async ({ quiet = false }: { quiet?: boolean } = {}) => {
    if (!quiet) {
      setLoading(true);
      setError(null);
      setPrerequisiteError(null);
      setJobError(null);
      setRecoveryError(null);
      setActionError(null);
    }
    try {
      // The fetches must start before allSettled sees them, or they run one after another and a
      // dropped connection escapes to the outer catch instead of failing just its own collector.
      const [prerequisiteResult, jobResult, recoveryResult, actionResult] = await Promise.allSettled([
        fetch("/api/v1/operations/prerequisites").then((response) => readJson<{ checks: Prerequisite[] }>(response)),
        fetch("/api/v1/jobs?limit=25").then((response) => readJson<{ jobs: Job[] }>(response)),
        fetch("/api/v1/operations/recovery-kit").then((response) => readJson<RecoveryKit>(response)),
        fetch("/api/v1/operations/action-center").then((response) => readJson<ActionCenter>(response)),
        loadScan(),
      ]);
      if (actionResult.status === "fulfilled" && Array.isArray(actionResult.value?.notices) && actionResult.value.summary) { setActionCenter(actionResult.value); setActionError(null); }
      else {
        setActionCenter(null);
        setActionError(actionResult.status === "rejected" ? errorWords(actionResult.reason, "Protection checks returned incomplete data.") : "Protection checks returned incomplete data.");
      }
      if (prerequisiteResult.status === "fulfilled" && Array.isArray(prerequisiteResult.value?.checks)) { setChecks(prerequisiteResult.value.checks); setPrerequisiteError(null); }
      else { setChecks([]); setPrerequisiteError(prerequisiteResult.status === "rejected" ? errorWords(prerequisiteResult.reason, "Prerequisite checks could not finish.") : "Prerequisite checks could not finish."); }
      if (jobResult.status === "fulfilled" && Array.isArray(jobResult.value?.jobs)) { setJobs(jobResult.value.jobs); setJobError(null); }
      else setJobError(jobResult.status === "rejected" ? errorWords(jobResult.reason, "Activity could not be read.") : "Activity could not be read.");
      if (recoveryResult.status === "fulfilled" && Array.isArray(recoveryResult.value?.checks) && recoveryResult.value.summary && recoveryResult.value.product && Array.isArray(recoveryResult.value.evidence?.controllerBackups)) { setRecoveryKit(recoveryResult.value); setRecoveryError(null); }
      else {
        setRecoveryKit(null);
        setRecoveryError(recoveryResult.status === "rejected" ? errorWords(recoveryResult.reason, "The rebuild checklist returned incomplete data.") : "The rebuild checklist returned incomplete data.");
      }
    } catch (requestError) {
      setError(errorWords(requestError, "Unable to inspect prerequisites."));
    } finally {
      if (!quiet) setLoading(false);
    }
  }, [loadScan]);

  useEffect(() => { void refresh(); }, [refresh]);

  // While a job runs, the only thing that changes is the job list. Refreshing everything every ten
  // seconds re-ran the prerequisite checks, the host inventory and the recovery kit each time -
  // forty-odd child processes a poll, because both server caches are also ten seconds - to learn
  // nothing new. Poll the jobs alone, and refresh the rest once when the run is over.
  const running = jobs.some((job) => ["applying", "verifying"].includes(job.state));
  useEffect(() => {
    if (!running) return undefined;
    let busy = false;
    const interval = window.setInterval(() => {
      // A tab left open in the background polled all night; the next tick after it is shown catches up.
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      fetch("/api/v1/jobs?limit=25").then((response) => (response.ok ? response.json() : null)).then((body: { jobs?: typeof jobs } | null) => { if (Array.isArray(body?.jobs)) setJobs(body.jobs); }).catch(() => {}).finally(() => { busy = false; });
    }, 10_000);
    return () => window.clearInterval(interval);
  }, [running]);
  // The moment the last running job finishes, one full refresh picks up what it changed.
  const [wasRunning, setWasRunning] = useState(false);
  useEffect(() => {
    if (running) { setWasRunning(true); return; }
    if (wasRunning) { setWasRunning(false); void refresh({ quiet: true }); }
  }, [running, wasRunning, refresh]);

  const awaitingApproval = useMemo(() => jobs.find((job) => job.state === "awaiting_approval"), [jobs]);

  // A reconnect done here by hand lifts an automatic reconnect's hold, so both are read again after it.
  const autoReconnect = useAutoReconnect(csrfToken);
  const { start: startOperation, dialog: operationDialog } = useOperation(csrfToken, () => { void refresh(); void autoReconnect.refresh(); });
  // A finding's fix: approved in the same dialog, followed here, and checked again when it ends.
  const recheck = useCallback(async () => {
    const [fresh] = await Promise.all([loadScan(), autoReconnect.refresh()]);
    void fetch("/api/v1/jobs?limit=25").then((response) => readJson<{ jobs: Job[] }>(response)).then((body) => { if (Array.isArray(body?.jobs)) setJobs(body.jobs); }).catch(() => undefined);
    return fresh;
  }, [loadScan, autoReconnect]);
  const fixes = useRepairFixes({ csrfToken, recheck });

  // Something left unread (an outage, the admin service down): a job ending elsewhere, or BoxPilot
  // answering again (M89), reads the whole page again; otherwise the scan and the jobs are enough.
  const incomplete = Boolean(scanError || prerequisiteError || jobError || actionError || (role === "owner" && recoveryError) || (scan?.sourceStatus === "partial"));
  const incompleteRef = useRef(incomplete);
  incompleteRef.current = incomplete;
  useEffect(() => onPageRefresh({ asked: () => refresh(), job: () => (incompleteRef.current ? refresh({ quiet: true }) : recheck()) }), [refresh, recheck]);

  // Every check that reads through the admin service came back unread: ask it directly, once per
  // scan, and say its answer in the verdict rather than leave a button for it further down (M89).
  const ownHelperChecks = role === "owner" || role === "operator" ? [...helperChecks, ...operatorHelperChecks] : helperChecks;
  const helperUnread = Boolean(scan && scan.sourceStatus === "partial" && ownHelperChecks.every((name) => scan.unavailableChecks.includes(name)));
  const probeFor = helperUnread ? scanCount : null;
  useEffect(() => {
    if (probeFor === null) return undefined;
    let gone = false;
    inspectOperation<{ helperVersion?: string }>("canary.verify").then(
      ({ result }) => { if (!gone) setProbe({ scan: probeFor, state: "answered", words: `Asked directly, the admin service answers${result?.helperVersion ? ` (version ${result.helperVersion})` : ""}, so it was busy or slow during the scan rather than down. Check again.` }); },
      (failure: unknown) => {
        if (gone) return;
        setProbe(probeSilent(failure)
          ? { scan: probeFor, state: "silent", words: `Asked directly, it did not answer either: ${errorWords(failure, "no reply.")}` }
          : { scan: probeFor, state: "failed", words: `Asking the admin service directly did not work: ${errorWords(failure, "no reply.")}` });
      },
    );
    return () => { gone = true; };
  }, [probeFor]);
  const serviceProbe: ServiceProbe | null = probeFor === null ? null : probe?.scan === probeFor ? probe : { scan: probeFor, state: "asking", words: "Asking the admin service directly whether it answers…" };

  // The admin service not answering is the verdict, said once at the top with what to run (M89).
  const serviceFinding = scan?.findings.find((finding) => finding.id === adminServiceFindingId) ?? null;
  const serviceDown = Boolean(serviceFinding) || serviceProbe?.state === "silent";
  const problems = (scan?.findings ?? []).filter((finding) => finding.id !== adminServiceFindingId);
  const present = new Set(problems.map((problem) => problem.id));
  // Fixed from this page and gone from the scan since: shown once more, as fixed, above the rest.
  const justFixed = Object.values(fixes.remembered).filter((finding) => !present.has(finding.id) && fixes.runs[finding.id] && ["fixed", "scheduled"].includes(fixes.runs[finding.id].phase));
  // Still running, but gone from a scan read meanwhile (another tab's fix, a refresh): keep its card.
  const inFlight = Object.values(fixes.remembered).filter((finding) => !present.has(finding.id) && fixes.runs[finding.id] && ["queued", "running", "checking", "still"].includes(fixes.runs[finding.id].phase));
  const dismissed = scan?.dismissed ?? [];
  const busyRun = (id: string) => ["queued", "running", "checking"].includes(fixes.runs[id]?.phase ?? "");
  // "Fix the safe ones": each finding's first fix, when it is low risk, this role may start it, and it is not already running.
  const safe: BatchEntry[] = problems.flatMap((finding) => {
    const fix = fixesOf(finding).find((entry) => mayStart(role, entry.operationId));
    return fix && fix.kind !== "schedule" && tierOf(fix) === "low" && !busyRun(finding.id) ? [{ finding, fix }] : [];
  });
  const counts = scan?.counts ?? { critical: 0, warning: 0, info: 0 };
  // The admin service's own finding is one of the scan's criticals; the verdict names it apart.
  const otherCritical = Math.max(0, counts.critical - (serviceFinding ? 1 : 0));
  const verdict: { status: Status; label: string; sentence: string } = loading && !scan
    ? { status: "unknown", label: "Checking", sentence: "Checking this server…" }
    : serviceDown ? { status: "danger", label: "Admin service down", sentence: `BoxPilot's admin service is not answering, so most of this server could not be checked.${problems.length ? ` ${countOf(problems.length, "other thing")} to fix in what could be read${otherCritical > 0 ? `, ${otherCritical} of them critical` : ""}.` : ""}` }
    : !scan ? { status: "unknown", label: "Not checked", sentence: "The problem scan could not finish, so this page cannot say what is wrong. Check again." }
      : counts.critical ? { status: "danger", label: `${counts.critical} critical`, sentence: `${countOf(problems.length, "thing")} to fix, ${counts.critical} of them critical. Each says what is wrong and what its fix does.` }
        : counts.warning ? { status: "warning", label: `${counts.warning} to fix`, sentence: `${countOf(problems.length, "thing")} to fix. Each says what is wrong and what its fix does.` }
          : counts.info ? { status: "neutral", label: `${counts.info} to consider`, sentence: "Nothing is broken; a few things are worth doing." }
            : scanError ? { status: "unknown", label: "Not fully checked", sentence: "Nothing wrong in what could be read." }
              : { status: "good", label: "Nothing to fix", sentence: "This scan found nothing to fix." };

  const card = (finding: Finding, gone = false) => (
    <FindingCard key={finding.id} finding={finding} role={role} run={fixes.runs[finding.id]} gone={gone}
      onFix={(fix) => fixes.start(finding, fix)} onDismiss={() => fixes.dismiss({ kind: "finding", finding })} onOpen={onNavigate}
      onDismissTry={finding.lastAttempt ? () => fixes.dismiss({ kind: "job", jobId: finding.lastAttempt!.jobId, title: finding.lastAttempt!.title }) : undefined}
      onMoreTime={() => fixes.moreTime(finding)}
      extra={droppedDrive(finding) && !gone ? <DriveAutoReconnect drive={droppedDrive(finding)!} control={autoReconnect} /> : undefined} />
  );

  const dismissedColumns: Array<TableColumn<Finding>> = [
    { id: "finding", header: "Finding", className: "rp-cell-wrap rp-cell-strong", cell: (finding) => finding.title },
    { id: "reason", header: "Why", className: "rp-cell-wrap", cell: (finding) => finding.dismissal?.reason ?? "" },
    { id: "when", header: "Dismissed", numeric: true, hideOnPhone: true, cell: (finding) => (finding.dismissal?.at ? new Date(finding.dismissal.at).toLocaleDateString() : "—") },
    { id: "back", header: <span className="ui-visually-hidden">Bring back</span>, label: "", cell: (finding) => (role === "owner" || role === "operator" ? <Button variant="ghost" onClick={() => void fixes.restore(finding.id)} aria-label={`Bring back: ${finding.title}`}>Bring back</Button> : null) },
  ];

  // One notice for everything this check could not read, naming the cause when it is known and
  // carrying the retry (M89, s1-05 Design #1): the same partial failure was said four to seven times.
  const ownsRebuild = role === "owner";
  const unread = [
    ...(scan?.sourceStatus === "partial" ? scan.unavailableChecks : !scan && scanError ? ["the problem scan"] : []),
    ...(prerequisiteError ? ["prerequisites"] : []),
    ...(actionError ? ["protection checks"] : []),
    ...(recoveryError && ownsRebuild ? ["the rebuild checklist"] : []),
    ...(jobError ? ["Activity"] : []),
  ];
  const reasons = [...new Set([!scan ? scanError : null, prerequisiteError, actionError, ownsRebuild ? recoveryError : null, jobError].filter((reason): reason is string => Boolean(reason)))];
  const notRead = unread.length ? <p>Not read: {unread.join(", ")}. What could be read is below.</p> : null;
  const checkAgain = <Button onClick={() => void refresh()} disabled={loading}>{loading ? "Checking…" : "Check again"}</Button>;
  const commands = serviceFinding?.commands?.length ? serviceFinding.commands : ["sudo systemctl restart boxpilot-helper", "sudo sh /opt/boxpilot/scripts/boxpilot-doctor.sh --control-plane"];
  const verdictNotice = serviceDown ? (
    <Notice tone="danger" className="rp-verdict" title="BoxPilot's admin service is not answering" action={checkAgain}>
      <p>{serviceFinding?.detail ?? "BoxPilot reads the drives, apps and shares, and makes every change, through its admin service (boxpilot-helper), so none of that can be checked or fixed from here until it is back."}</p>
      <p>On the server over SSH, run <code>{commands[0]}</code>, then check again.{commands[1] ? <> If it does not stay up, <code>{commands[1]}</code> says why.</> : null}</p>
      {/* What it said when asked directly, answered included: the scan's finding and the ask can disagree. */}
      {serviceProbe && serviceProbe.state !== "asking" && <p>{serviceProbe.words}</p>}
      {notRead}
    </Notice>
  ) : (unread.length > 0 || reasons.length > 0) && !loading ? (
    <Notice tone="warning" className="rp-verdict" title="Not everything could be checked" action={checkAgain}>
      {notRead}
      {reasons.length > 0 && <p>{reasons.join(" ")}</p>}
      {serviceProbe && <p>{serviceProbe.words}</p>}
    </Notice>
  ) : null;

  return (
    <div className="rp cc" data-density="compact">
      <PageHeader
        title="Repair"
        status={{ status: verdict.status, label: verdict.label }}
        summary={verdict.sentence}
        meta={<>critical <b>{counts.critical}</b> · to fix <b>{counts.warning}</b> · suggestions <b>{counts.info}</b> · dismissed <b>{dismissed.length}</b>{scan?.checkedAt ? <> · checked <b>{clockTime(scan.checkedAt)}</b></> : null}</>}
        actions={<>
          {/* Every fix runs through the admin service: while it is down each would wait for it and fail. */}
          {safe.length > 0 && <Button variant="primary" risk="low" onClick={() => fixes.startBatch(safe)} disabled={fixes.busy || serviceDown}
            title={serviceDown && !fixes.busy ? "BoxPilot's admin service is not answering, so no fix can run until it is back." : undefined}>{fixes.busy ? "Fixing…" : `Fix the safe ones (${safe.length})`}</Button>}
          <Button variant="ghost" onClick={() => void refresh()} disabled={loading}>{loading ? "Checking…" : "Check again"}</Button>
        </>}
        about="What is wrong on this server, worst first, each with the fix that fixes it. A fix runs through the approval dialog at its own tier, and the finding is checked again when it ends. Below the findings: prerequisites, the approval desk, the helper, BoxPilot's own resources, protection gaps, the rebuild checklist, the runbook and Activity."
      />

      {verdictNotice}
      {fixes.notice && <p className="rp-note" role="status">{fixes.notice}</p>}
      {error && <p className="rp-note" data-tone="danger" role="alert">{error}</p>}
      {operationDialog}
      {fixes.dialog}
      {reviewing && (
        <ApproveDialog operationId={reviewing.type.replace(/^op:/, "")} title={reviewing.title} parameters={noParameters} existingJobId={reviewing.id} csrfToken={csrfToken}
          preview={reviewing.recovery?.reason ? <span>{reviewing.recovery.reason}</span> : undefined} onClose={() => { setReviewing(null); void refresh(); }} />
      )}
      {again && (
        <ApproveDialog operationId={again.type.replace(/^op:/, "")} title={again.title} parameters={again.parameters ?? noParameters} csrfToken={csrfToken}
          preview={<span>Runs {again.title} again with the same settings. The last run failed: {again.error ?? "no error was recorded"}</span>} onClose={() => { setAgain(null); void refresh(); }} />
      )}

      {/* Problems first, worst first: every entry here was a real failure that took a shell to explain. */}
      {(justFixed.length > 0 || inFlight.length > 0) && (
        <Panel title="Just now" label="Fixed just now" count={{ status: "good", label: String(justFixed.length + inFlight.length) }}>
          <div className="rp-list">{inFlight.map((finding) => card(finding))}{justFixed.map((finding) => card(finding, true))}</div>
        </Panel>
      )}
      {groups.map((group) => {
        const list = problems.filter((problem) => problem.severity === group.severity);
        if (!list.length) return null;
        return (
          <Panel key={group.severity} title={group.title} label={`${group.title}, ${list.length}`} count={{ status: severityStatus[group.severity], label: String(list.length) }} meta={group.summary}>
            <div className="rp-list">{list.map((finding) => card(finding))}</div>
          </Panel>
        );
      })}
      {scan && !scanError && problems.length === 0 && justFixed.length === 0 && (
        <p className="rp-note" data-tone="good"><StatusChip status="good">Problem scan complete</StatusChip><span>No repair findings.</span></p>
      )}
      {dismissed.length > 0 && (
        <Panel title="Dismissed" label={`Dismissed, ${dismissed.length}`} count={{ status: "neutral", label: String(dismissed.length) }} meta="each comes back if it changes"
          actions={<Button variant="ghost" aria-expanded={showDismissed} onClick={() => setShowDismissed((value) => !value)}>{showDismissed ? "Hide" : "Show"}</Button>}>
          {showDismissed && <Table caption="Dismissed findings" columns={dismissedColumns} rows={dismissed} rowKey={(finding) => finding.id} rowStatus={(finding) => severityStatus[finding.severity]} />}
        </Panel>
      )}

      <div className="rp-grid">
        <Prerequisites checks={checks} loading={loading} unread={Boolean(prerequisiteError)} role={role} startOperation={startOperation} />
        <ApprovalDesk key={awaitingApproval?.id ?? "none"} csrfToken={csrfToken} job={awaitingApproval} onChanged={refresh} />
      </div>

      <div className="rp-grid rp-grid--three">
        <RuntimeHealth />
        <ControllerDoctor onOpenBackups={() => onNavigate("backups")} />
        <PackageRecovery csrfToken={csrfToken} />
      </div>

      <ProtectionGaps center={actionCenter} unread={Boolean(actionError)} onNavigate={onNavigate} />
      <RebuildChecklist kit={recoveryKit} unread={Boolean(recoveryError)} owns={ownsRebuild} csrfToken={csrfToken} />

      {/* Beside the recovery kit: the kit says whether this server could be rebuilt, the runbook
          says what it is and how to put each thing back (M34.4). */}
      <ServerRunbook />

      <ActivityPanel jobs={jobs} unread={Boolean(jobError)} role={role} csrfToken={csrfToken} onReview={setReviewing} onRetry={setAgain} />
    </div>
  );
}
