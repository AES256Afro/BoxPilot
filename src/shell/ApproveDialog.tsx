import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { approveJob, getJob, getJobApproval, oneTimeFields, retryWithMoreTime, stageOperation, waitForJob, type ApprovalPolicy, type Job, type RiskTier, cancelJob } from "../operations";
import { OneTimeResult } from "./OneTimeResult";
import { useDialogFocus } from "../useDialogFocus";
import { jobWarnings } from "../JobWarnings";
import { formatDuration, jobTimeout } from "../JobTimeout";
import { JobLogView } from "../JobLogView";
import { adviseRetry } from "../retryAdvice";
import { openView, viewIsShowing } from "../activityEvents";
import { pageFollowsJob } from "./refresh";
import { errorWords } from "../http";
import { Button, Facts, Field, JobProgress, Notice, Progress, SecretInput, TextInput, riskOf } from "../ui";
import { CloseIcon, LockIcon } from "../ui/icons";
import "./look.css";
import "./approve.css";
import { tooShort } from "../passwordRule";

/**
 * The one approval surface for registered operations (ADR-001 risk tiers), in the console's look
 * (M33.13):
 *   low    → "Run"    (one click)
 *   medium → "Confirm and run" after a preview
 *   high   → password (unless the session is elevated) + typed confirmation where the operation
 *            asks for one, then "Approve and run"
 * The tier leads the dialog, in words and with its colour, before what the operation will do.
 * Stages the job (or reads one already staged), approves it, then follows it with the kit's
 * JobProgress and shows how it ended with the job log.
 */

const tierName: Record<RiskTier, string> = { low: "Low risk", medium: "Medium risk", high: "High risk" };

/** What approving asks of the owner, said beside the tier. */
function tierAsks(tier: RiskTier, policy: ApprovalPolicy | null, confirm: boolean): string {
  if (!policy) return "Reading what approving it needs…";
  if (tier === "high" && policy.elevated && !policy.passwordRequired) return confirm ? "Session elevated, no password needed right now. Type the confirmation to go ahead." : "Session elevated, no password needed right now.";
  if (policy.passwordRequired) {
    const always = policy.mode === "always-password" && tier !== "high" ? " Approvals are set to always ask for it." : "";
    return `${confirm ? "Your password and the typed confirmation." : "Your password."}${always}`;
  }
  if (confirm) return "Check what it will do, then type the confirmation.";
  return tier === "low" ? "One click: nothing more is asked." : "Check what it will do, then confirm.";
}

export interface PendingOperation {
  operationId: string;
  title: string;
  parameters: Record<string, unknown>;
  preview?: ReactNode;
  /** When set, the exact text must be typed before the operation can be approved (destructive actions). */
  confirmText?: string;
  /** Told the job once it is staged, before anything is approved (Repair records which finding it fixes). */
  onStaged?: (job: Job) => void;
  /**
   * Told the job once the server has accepted its approval, so it will run. A staged job can still be
   * withdrawn by cancelling; something that must only happen when the job runs (an agent's card
   * being decided) waits for this instead.
   */
  onApproved?: (job: Job) => void;
  /**
   * Told once a job this dialog staged and then withdrew (Cancel, Escape, the dialog going away) is
   * cancelled, or the cancel was refused because someone approved it meanwhile from another page or
   * a push: a page that shows the job's state reads it again then, not before the cancel landed.
   */
  onWithdrawn?: (jobId: string) => void;
  /**
   * Told when the dialog is closed, with the job as it ended here: null when it was cancelled, could
   * not be staged, or was not followed to its end. A form closes before its approval opens, so the
   * page puts it back, as it was filled in, unless the job completed. Never told of a dialog closed
   * with "Keep working": the job ends minutes later, on a page that has moved on, and a form put
   * back then lands over whatever is open. That job's end is in Activity and behind the bell.
   */
  onClosed?: (job: Job | null) => void;
  /**
   * Once the job is approved and running, hand it over rather than following it here: Repair streams
   * its log in the finding's card and re-checks the finding when it ends (M35). The approval itself is
   * exactly the same; only who watches the run changes. The caller closes the dialog.
   */
  handoff?: (job: Job) => void;
  /**
   * Stage "Try again with more time" for this timed-out job instead of staging `operationId` with
   * `parameters` (M30.3). Activity opens the dialog this way, and so does a timed-out job on Home;
   * the dialog does it for itself when a job it ran out of time.
   */
  moreTimeFor?: string;
  /**
   * Approve a job someone already staged instead of staging a new one (M36: Home, Ops, Activity).
   * The dialog reads its current approval policy; closing it leaves the job waiting, as it found it.
   */
  existingJobId?: string;
  /**
   * The operation that comes after this one, offered as "Next" once this one has completed (Agents:
   * install Unsloth, then download the model, then start the runner). Nothing is staged until the
   * person presses it, and it opens in its own dialog, approved at its own tier like any other.
   */
  next?: PendingOperation;
  /**
   * What comes after this one when it is not an operation but a place: a form to fill in (mount the
   * drive just formatted), or another page (copy backups to the drive just mounted). Offered as
   * "Next: …" once this one has completed; pressing it closes the dialog and opens it.
   */
  after?: { label: string; open: () => void };
  /**
   * Who suggested this step when it was not the person approving it: an agent's name, or the
   * assistant. Its `preview` is then the model's own words, which text the model read can steer, so
   * the dialog says whose words they are and shows everything the operation is given, unfolded.
   */
  proposedBy?: string;
  /** What the operation does in BoxPilot's own words, shown above a proposer's reason, which may say otherwise. */
  description?: string | null;
}

interface Props extends PendingOperation {
  csrfToken: string;
  onClose: () => void;
  onFinished?: (job: Job) => void;
  /**
   * Told the job this dialog will follow to its end and hand to `onFinished`; returns what to call
   * if it loses track of it. `useOperation` gives it, so the job feed leaves that job's end to the page.
   */
  onFollowing?: (jobId: string) => (() => void) | void;
  /** Opens `next` in place of this dialog; without it, no Next is offered. */
  onNext?: (operation: PendingOperation) => void;
}

type Phase = "staging" | "ready" | "approving" | "running" | "done" | "error";

/** A staged parameter, as the job records it (secrets are placeholders there). */
function parameterText(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value);
}

function ParameterList({ parameters }: { parameters: Record<string, unknown> }) {
  return (
    <ul className="approve-params">
      {Object.entries(parameters).map(([name, value]) => <li key={name}><code>{name}</code> <span>{parameterText(value)}</span></li>)}
    </ul>
  );
}

export function ApproveDialog({ operationId, title, parameters, preview, confirmText, csrfToken, onClose, onFinished, onStaged, onApproved, onWithdrawn, onClosed, handoff, moreTimeFor, existingJobId, next, after, onNext, proposedBy, description, onFollowing }: Props) {
  const [phase, setPhase] = useState<Phase>("staging");
  const [job, setJob] = useState<Job | null>(null);
  const [finished, setFinished] = useState<Job | null>(null);
  const [policy, setPolicy] = useState<ApprovalPolicy | null>(null);
  const [password, setPassword] = useState("");
  const [typedConfirm, setTypedConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const runningRef = useRef(false);
  const dialogRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const observation = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const stagedRef = useRef<{ jobId: string | null; approvalStarted: boolean; withdrawn: boolean; owned: boolean } | null>(null);
  // Closed with "Keep working" while its job runs: the job is still followed to its end, so the page
  // reads its facts again then (onFinished), but nothing here is drawn again and nothing is put back.
  const detached = useRef(false);
  // Staging the same operation again after it failed ("Try again").
  const [attempt, setAttempt] = useState(0);
  const titleId = useId();
  const formId = useId();
  // The timed-out job being tried again with more time, if that is what is staged.
  const [retryFrom, setRetryFrom] = useState<string | null>(moreTimeFor ?? null);
  // Read through refs so a caller's new callback does not stage the job again.
  const onStagedRef = useRef(onStaged);
  onStagedRef.current = onStaged;
  const onApprovedRef = useRef(onApproved);
  onApprovedRef.current = onApproved;
  const onWithdrawnRef = useRef(onWithdrawn);
  onWithdrawnRef.current = onWithdrawn;
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const handoffRef = useRef(handoff);
  handoffRef.current = handoff;
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;
  const onFollowingRef = useRef(onFollowing);
  onFollowingRef.current = onFollowing;
  useDialogFocus(dialogRef);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (!detached.current) observation.current?.abort(); };
  }, []);

  useEffect(() => {
    let cancelled = false;
    // A job this dialog did not stage is not its to withdraw: closing leaves it waiting.
    const owned = !(existingJobId && !retryFrom);
    const stagedState = { jobId: null as string | null, approvalStarted: false, withdrawn: false, owned };
    stagedRef.current = stagedState;
    const withdraw = () => {
      if (!stagedState.owned || !stagedState.jobId || stagedState.approvalStarted || stagedState.withdrawn) return;
      stagedState.withdrawn = true;
      const jobId = stagedState.jobId;
      void cancelJob(jobId, csrfToken).catch(() => undefined).then(() => onWithdrawnRef.current?.(jobId));
    };
    setPhase("staging"); setJob(null); setFinished(null); setPolicy(null); setError(null); setPassword(""); setTypedConfirm("");
    // A retry with more time is staged by the server from the timed-out job, and then approved
    // here exactly like anything else: same tier, same password or typed confirmation.
    const existing = async () => {
      const [{ job: current }, approval] = await Promise.all([getJob(existingJobId!), getJobApproval(existingJobId!)]);
      if (current.state !== "awaiting_approval") throw new Error(`This job is no longer waiting for approval (${current.state.replaceAll("_", " ")}). Activity shows how it ended.`);
      return { job: current, approval };
    };
    (retryFrom ? retryWithMoreTime(retryFrom, csrfToken) : owned ? stageOperation(operationId, parameters, csrfToken) : existing())
      .then((staged) => { stagedState.jobId = staged.job.id; if (cancelled) { withdraw(); return; } setJob(staged.job); setPolicy(staged.approval); setPhase("ready"); onStagedRef.current?.(staged.job); })
      .catch((stageError: unknown) => { if (cancelled) return; setError(errorWords(stageError, "Could not prepare this action.")); setPhase("error"); });
    return () => { cancelled = true; withdraw(); };
  }, [operationId, parameters, csrfToken, retryFrom, existingJobId, attempt]);

  // Dismissing a staged-but-unapproved job withdraws it so Activity does not fill with orphans.
  const dismiss = useCallback(() => {
    // A job that is running carries on without this dialog (an install runs for up to 25 minutes, an
    // update for hours): closing lets the person get on, and withdraws nothing. The page is told how
    // it ended when it does.
    if (phase === "running") { detached.current = true; onClose(); return; }
    if (job && phase === "ready" && stagedRef.current?.owned && !stagedRef.current.withdrawn) {
      stagedRef.current.withdrawn = true;
      const jobId = job.id;
      void cancelJob(jobId, csrfToken).catch(() => undefined).then(() => onWithdrawnRef.current?.(jobId));
    }
    onClose();
    onClosedRef.current?.(finished);
  }, [job, phase, finished, csrfToken, onClose]);

  // Escape closes the dialog (and withdraws the staged job) like Cancel does, unless something
  // opened over it has Escape first. It acts on the dialog as drawn, through the ref and attached as
  // it is drawn: attached again by an effect after each phase, an Escape pressed just as the job
  // started running closed it as if it had been cancelled, and its end never reached the page.
  const dismissNow = useRef(dismiss);
  dismissNow.current = dismiss;
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || (busyRef.current && !runningRef.current)) return;
      const dialogs = document.querySelectorAll('[aria-modal="true"]');
      if (dialogRef.current && dialogs.length && dialogs[dialogs.length - 1] !== dialogRef.current) return;
      dismissNow.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const approve = useCallback(async () => {
    if (!job || busyRef.current) return;
    busyRef.current = true;
    if (stagedRef.current) stagedRef.current.approvalStarted = true;
    const tracking = new AbortController();
    observation.current = tracking;
    let accepted = false;
    let lostTrack: (() => void) | undefined;
    setPhase("approving");
    setError(null);
    try {
      await approveJob(job.id, csrfToken, password || undefined, typedConfirm || undefined);
      accepted = true;
      // Accepted, so it runs whether or not this dialog is still here to follow it.
      onApprovedRef.current?.(job);
      if (!mounted.current || tracking.signal.aborted) return;
      if (password) window.dispatchEvent(new Event("boxpilot:auth-changed"));
      setPassword("");
      if (handoffRef.current) { handoffRef.current(job); return; }
      // JobProgress shows the run as it happens; this waits for the end, so the dialog can say how
      // it went and hand the finished job to the page.
      setPhase("running");
      lostTrack = onFollowingRef.current?.(job.id) ?? undefined;
      const ended = await waitForJob(job.id, { signal: tracking.signal });
      if (tracking.signal.aborted) return;
      if (!mounted.current) {
        // Closed with "Keep working": the page reads again, and that is all. Its form is not put back.
        if (detached.current) onFinishedRef.current?.(ended);
        return;
      }
      setJob(ended);
      setFinished(ended);
      setPhase(ended.state === "completed" ? "done" : "error");
      if (ended.state !== "completed") setError(ended.error ?? "The operation did not complete");
      onFinishedRef.current?.(ended);
    } catch (approveError) {
      if (tracking.signal.aborted) return;
      // Lost track of a running job (no such job, five failed reads while BoxPilot answered, or two
      // hours; a restart is waited out): its end is the feed's to tell.
      if (accepted) lostTrack?.();
      if (!mounted.current) return;
      if (!accepted && stagedRef.current) stagedRef.current.approvalStarted = false;
      const detail = errorWords(approveError, accepted ? "Could not follow this job." : "Could not approve this job.");
      setError(accepted ? `${/[.!?]$/.test(detail) ? detail : `${detail}.`} The job may still be running. Check Activity for its current state.` : detail);
      setPhase(accepted ? "error" : "ready");
      if (!accepted) {
        // The policy was read when the job was staged. If the elevated session lapsed since, the
        // server now wants the password: show the field at once, then re-read the real policy.
        if (/owner password/i.test(detail)) setPolicy((current) => current ? { ...current, passwordRequired: true, elevated: false } : current);
        const jobId = job.id;
        void getJobApproval(jobId).then((fresh) => {
          if (mounted.current && stagedRef.current?.jobId === jobId) setPolicy((current) => current ? { ...current, ...fresh } : fresh);
        }).catch(() => undefined);
      }
    } finally {
      if (observation.current === tracking) observation.current = null;
    }
  }, [job, csrfToken, password, typedConfirm]);

  // Worked out as it is drawn: set by an effect, an expired approval was drawn once with its button on.
  const deadline = policy?.expiresAt ?? null;
  const [passed, setPassed] = useState<string | null>(null);
  const approvalExpired = Boolean(policy?.expired || (deadline && (passed === deadline || Date.parse(deadline) <= Date.now())));
  useEffect(() => {
    const remaining = deadline ? Date.parse(deadline) - Date.now() : Number.NaN;
    if (!(remaining > 0)) return;
    const timer = window.setTimeout(() => setPassed(deadline), remaining);
    return () => window.clearTimeout(timer);
  }, [deadline]);

  const tier: RiskTier = policy?.tier ?? "high";
  const hasWarnings = jobWarnings(finished?.result).length > 0;
  const ranOut = phase === "error" && jobTimeout(finished) !== null;
  const passwordRequired = policy ? policy.passwordRequired : true;
  const confirmRequired = confirmText ?? policy?.confirmText ?? null;
  const busy = phase === "staging" || phase === "approving" || phase === "running";
  busyRef.current = busy;
  runningRef.current = phase === "running";
  // What a failed run offers beside Close (Home and Repair already do): the place the fix is, when
  // the error names one, else the same thing again. A job that ran out of time has "more time" in
  // its log; one this dialog did not stage, or a cancelled one, is not its to run again.
  const advice = phase === "error" && finished?.state === "failed" && jobTimeout(finished) === null ? adviseRetry(finished.error) : null;
  const fixElsewhere = advice?.next ?? null;
  // The fix is on the page under this dialog, at the tab it is on: closing is how to get to it, and
  // the form to correct is still there as it was filled in.
  const fixHere = fixElsewhere ? viewIsShowing(fixElsewhere.view, fixElsewhere.tab) : false;
  const canTryAgain = Boolean(advice?.retry && !fixElsewhere && !retryFrom && !existingJobId);
  const ended = phase === "done" || phase === "error";
  const actionLabel = phase === "running" ? "Running…" : phase === "approving" ? "Approving…" : passwordRequired ? "Approve and run" : tier === "low" ? "Run" : "Confirm and run";
  const canApprove = !approvalExpired && !busy && phase === "ready" && !(passwordRequired && tooShort(password)) && !(Boolean(confirmRequired) && typedConfirm !== confirmRequired);
  const kicker = phase === "done" ? "Finished" : ranOut ? "Ran out of time" : phase === "error" ? "Needs attention" : retryFrom && phase === "ready" ? "Approval · more time" : "Approval";
  const operation = job?.type?.startsWith("op:") ? job.type.slice(3) : operationId;
  // What the job was given, which the approver may not have chosen themselves.
  const staged = job?.parameters ?? null;
  const stagedCount = staged ? Object.keys(staged).length : 0;
  const reason = !preview && job?.recovery?.reason ? job.recovery.reason : null;
  const retryNote = retryFrom && job?.recovery?.budgetMs ? job.recovery.budgetMs : null;
  const showParameters = !existingJobId && stagedCount > 0 && !ended;
  const explained = Boolean(description || preview || reason || retryNote || (existingJobId && job) || showParameters);
  // The job's own error is said by the job log below; the dialog says only what the log cannot.
  const ownError = error && !(finished && error === finished.error) ? error : null;
  const errorTitle = phase === "ready" ? "Not approved"
    : finished ? "It did not complete"
      : job && stagedRef.current?.approvalStarted ? "BoxPilot lost track of it"
        : "It could not be prepared";

  // Once it has finished, the way out is the next thing the keyboard reaches.
  useEffect(() => { if (ended) closeRef.current?.focus(); }, [ended]);

  // Once it can be approved, the keyboard is where approving starts: the typed confirmation, else
  // the password, else the button itself. The dialog opens while the job is still being staged, so
  // focus was on the dialog and the password three or four Tabs away. After a refused password the
  // field is back with what was typed selected, so typing again replaces it.
  const refused = useRef(false);
  refused.current = phase === "ready" && Boolean(error);
  useEffect(() => {
    if (phase !== "ready") return;
    const dialog = dialogRef.current;
    const secret = dialog?.querySelector<HTMLInputElement>('.approve-form input[autocomplete="current-password"]');
    if (refused.current && secret) { secret.focus(); secret.select(); return; }
    (dialog?.querySelector<HTMLElement>(".approve-form input:not([disabled])") ?? dialog?.querySelector<HTMLElement>(".approve-go:not([disabled])"))?.focus();
  }, [phase]);

  const submit = (event: FormEvent) => { event.preventDefault(); if (canApprove) void approve(); };
  // With nothing to type (low and medium), Enter anywhere in the dialog is its main button. A
  // control that has the keyboard keeps its own Enter (Cancel, Close, a disclosure), and a key held
  // down since before the dialog opened approves nothing.
  const onDialogKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" || event.repeat || event.defaultPrevented || passwordRequired || confirmRequired || !canApprove) return;
    if (event.target instanceof Element && event.target.closest("button, a, summary, input, textarea, select")) return;
    event.preventDefault();
    void approve();
  };

  return createPortal(
    <div className="approve-backdrop" role="presentation">
      {/* A click outside no longer dismisses (M50): it withdrew the staged job and lost the typed confirmation and password. Escape and Close do. */}
      <section ref={dialogRef} tabIndex={-1} className="approve-dialog look-console" role="dialog" aria-modal="true" aria-labelledby={titleId} data-phase={phase} data-tier={policy ? tier : undefined} onMouseDown={(event) => event.stopPropagation()} onKeyDown={onDialogKey}>
        <header className="approve-head">
          <div className="approve-heading">
            <span className="approve-kicker">{kicker}</span>
            <h2 id={titleId} className="approve-title">{title}</h2>
            {/* The job's short id, which Activity lists it by; the operation's id is with its parameters (M49). */}
            {job && <Facts className="approve-facts">job <code>{job.id.slice(0, 8)}</code></Facts>}
          </div>
          <button ref={closeRef} className="approve-close" type="button" onClick={dismiss} aria-label={phase === "running" ? "Keep working" : "Close dialog"} disabled={busy && phase !== "running"}><CloseIcon /></button>
        </header>

        <div className="approve-tier" data-tier={policy ? tier : "unknown"}>
          <span className="approve-tier__name">
            {policy && tier === "high" && <LockIcon className="approve-tier__lock" />}
            {policy ? tierName[tier] : "Risk tier"}
          </span>
          <span className="approve-tier__asks">{tierAsks(tier, policy, Boolean(confirmRequired))}</span>
        </div>

        <div className="approve-body">
          {phase === "staging" && <Progress label={retryFrom ? "Staging it again with more time…" : existingJobId ? "Reading the staged job…" : "Preparing…"} />}

          {explained && (
            <section className="approve-section" aria-labelledby={`${titleId}-what`}>
              <h3 id={`${titleId}-what`} className="approve-section__title">What it will do</h3>
              {description && <p className="approve-does">{description}</p>}
              {preview && proposedBy && <p className="approve-note">{proposedBy}'s reason, in its own words. BoxPilot has not checked it.</p>}
              {preview && <div className="approve-preview">{preview}</div>}
              {reason && <p className="approve-preview">{reason}</p>}
              {/* What "more time" changes, before it is approved: the same job, with a larger budget. */}
              {retryNote ? <p className="approve-preview">Runs it again with the same settings and gives it {formatDuration(retryNote)} to finish.</p> : null}
              {/* Approving what someone else staged (M36): say what it was staged with, and when. */}
              {existingJobId && job && (
                <div className="approve-staged">
                  <strong>Staged {job.createdAt ? new Date(job.createdAt).toLocaleString() : ""}</strong>
                  {stagedCount > 0 ? <ParameterList parameters={staged!} /> : <span> with no settings.</span>}
                </div>
              )}
              {proposedBy && staged && stagedCount === 0 && !existingJobId && !ended && <p className="approve-operation">Operation <code>{operation}</code>. It takes no settings.</p>}
              {showParameters && proposedBy && (
                <div className="approve-staged">
                  <strong>Exactly what it is given ({stagedCount})</strong>
                  <p className="approve-operation">Operation <code>{operation}</code></p>
                  <ParameterList parameters={staged!} />
                </div>
              )}
              {showParameters && !proposedBy && (
                <details className="approve-more">
                  <summary>Exactly what it is given ({stagedCount})</summary>
                  <p className="approve-operation">Operation <code>{operation}</code></p>
                  <ParameterList parameters={staged!} />
                </details>
              )}
            </section>
          )}

          {phase === "error" && !finished && ownError && <Notice tone="danger" live title={errorTitle}>{ownError}</Notice>}

          {phase === "ready" && (
            <form id={formId} className="approve-section approve-form" aria-labelledby={`${titleId}-how`} onSubmit={submit}>
              <h3 id={`${titleId}-how`} className="approve-section__title">To approve</h3>
              {ownError && <Notice tone="danger" live title={errorTitle}>{ownError}</Notice>}
              {policy?.expiresAt && (approvalExpired
                ? <Notice tone="warning" live title="This approval expired">Close it and stage the operation again with its credentials.</Notice>
                : <p className="approve-note" role="status">Credentials are held temporarily. Approve before {new Date(policy.expiresAt).toLocaleTimeString()}, or stage the operation again.</p>)}
              {confirmRequired && (
                <Field label="Typed confirmation" hint={<>Type <code>{confirmRequired}</code> exactly as shown.</>}>
                  <TextInput mono autoComplete="off" spellCheck={false} autoCapitalize="off" value={typedConfirm} onValueChange={setTypedConfirm} />
                </Field>
              )}
              {passwordRequired && (
                <Field label="Approval password" hint={policy?.mode === "always-password" ? "Your BoxPilot password. Approvals are set to ask for it every time." : "Your BoxPilot password. It also unlocks high-risk approvals for a short while."}>
                  <SecretInput autoComplete="current-password" value={password} onValueChange={setPassword} revealLabel="Show" />
                </Field>
              )}
              {!confirmRequired && !passwordRequired && <p className="approve-note">{tier === "low" ? "Nothing runs until you press Run." : "Nothing runs until you confirm."}</p>}
            </form>
          )}

          {job && (phase === "approving" || phase === "running") && (
            <section className="approve-section" aria-labelledby={`${titleId}-run`}>
              <h3 id={`${titleId}-run`} className="approve-section__title">Progress</h3>
              {phase === "approving" ? <Progress label="Sending the approval…" /> : <JobProgress jobId={job.id} title={title} showOutput />}
              {phase === "running" && <p className="approve-note">You can keep working. It carries on in Activity.</p>}
            </section>
          )}

          {ended && (
            <section className="approve-section" aria-labelledby={`${titleId}-end`}>
              <h3 id={`${titleId}-end`} className="approve-section__title">{phase === "done" ? "Result" : "What happened"}</h3>
              {phase === "done" && finished && (
                <Notice tone={hasWarnings ? "warning" : "success"} title={hasWarnings ? "Completed with follow-up needed." : "Completed."}>
                  {finished.steps.filter((step) => step.name === "verify").at(-1)?.detail ?? undefined}
                </Notice>
              )}
              {phase === "done" && finished && oneTimeFields(finished.result).length > 0 && <OneTimeResult jobId={finished.id} fields={oneTimeFields(finished.result)} csrfToken={csrfToken} />}
              {finished && ownError && <Notice tone="danger" live title={errorTitle}>{ownError}</Notice>}
              {finished && <JobLogView job={finished} title={title} fixOffered={Boolean(advice?.next)} onMoreTime={(timedOut) => setRetryFrom(timedOut.id)} />}
            </section>
          )}
        </div>

        <footer className="approve-foot">
          {ended ? (
            phase === "done" && next && onNext
              ? <>
                  <Button onClick={dismiss}>Close</Button>
                  <Button variant="primary" risk={riskOf(next.operationId)} onClick={() => onNext(next)}>Next: {next.title}</Button>
                </>
              : phase === "done" && after
                ? <>
                    <Button onClick={dismiss}>Close</Button>
                    <Button variant="primary" onClick={() => { dismiss(); after.open(); }}>Next: {after.label}</Button>
                  </>
              : fixElsewhere
                ? <>
                    {!fixHere && <Button onClick={dismiss}>Close</Button>}
                    {fixHere
                      ? <Button variant="primary" onClick={dismiss}>Close and fix it here</Button>
                      : <Button variant="primary" onClick={() => { dismiss(); openView(fixElsewhere.view, fixElsewhere.tab ? { tab: fixElsewhere.tab } : {}); }}>{fixElsewhere.label}</Button>}
                  </>
                : canTryAgain
                  ? <>
                      <Button onClick={dismiss}>Close</Button>
                      <Button variant="primary" onClick={() => setAttempt((value) => value + 1)}>Try again</Button>
                    </>
                  : <Button variant="primary" onClick={dismiss}>Close</Button>
          ) : (
            <>
              <Button onClick={dismiss} disabled={busy && phase !== "running"}>{phase === "running" ? "Keep working" : "Cancel"}</Button>
              <Button variant="primary" type="submit" form={formId} className="approve-go" data-tier={policy ? tier : undefined} busy={phase === "approving" || phase === "running"} disabled={!canApprove} onKeyDown={(event) => { if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault(); }}>{actionLabel}</Button>
            </>
          )}
        </footer>
      </section>
    </div>,
    document.body,
  );
}

/** Hook: `const { start, dialog } = useOperation(csrfToken, onFinished)`; render `{dialog}` once in the page. */
export function useOperation(csrfToken: string, onFinished?: (job: Job) => void) {
  // Each start is a dialog of its own (keyed), so an operation's `next` opens fresh in its place.
  const [pending, setPending] = useState<{ operation: PendingOperation; key: number } | null>(null);
  const start = useCallback((operation: PendingOperation) => setPending((current) => ({ operation, key: (current?.key ?? 0) + 1 })), []);
  const close = useCallback(() => setPending(null), []);
  // A job followed here is read for by this page when it ends (onFinished), so the job feed does not
  // ask the page for a second read of the same facts; once the page has gone, the feed has it back.
  const following = useRef(new Set<() => void>());
  useEffect(() => { const held = following.current; return () => { for (const release of held) release(); held.clear(); }; }, []);
  const follow = useCallback((jobId: string) => {
    const release = pageFollowsJob(jobId);
    following.current.add(release);
    return () => { following.current.delete(release); release(); };
  }, []);
  const dialog = pending ? <ApproveDialog key={pending.key} {...pending.operation} csrfToken={csrfToken} onClose={close} onFinished={onFinished} onFollowing={onFinished ? follow : undefined} onNext={start} /> : null;
  return { start, close, dialog, active: pending !== null };
}
