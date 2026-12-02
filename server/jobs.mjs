import { verifyPassword } from "./security.mjs";
import { defaultThrottle as throttle } from "./login-throttle.mjs";
import { approvalRequirement, defaultApprovalMode, elevationTtlMs, higherTier, normalizeApprovalMode } from "./ops/risk.mjs";
import { registry } from "./ops/index.mjs";
import { budgetFor, internalRefusal, nextBudgetMs, placeholderPaths, restoreSecrets, secretPaths, splitSecrets } from "./ops/registry.mjs";
import { restartsBoxPilot } from "./ops/services.mjs";
import { asSentence } from "./health-alerts.mjs";
import { helperErrorCode, helperFailure } from "./helper-errors.mjs";
import { formatDuration, jobTimeoutRecord, mayStillBeRunning, timeoutMessage, timeoutOf } from "./timeouts.mjs";
import { productVersion } from "./version.mjs";

export const stagedSecretTtlMs = 30 * 60_000;
/**
 * How long a staged job may wait for an approval nobody gives (M36). Past this it is cancelled, with
 * a notice: a job staged three weeks ago was staged against a server that has moved on since.
 */
export const approvalMaxAgeMs = 7 * 24 * 60 * 60_000;
/** A failed job someone has looked at and let go: it stays in Activity and stops asking for attention. */
export const dismissed = (job) => (job?.steps ?? []).some((step) => step.name === "dismissed" && step.state === "completed");
/** A job that ran but whose result BoxPilot could not save; it carries a failed "record" step. */
export const recordFailed = (job) => (job?.steps ?? []).some((step) => step.name === "record" && step.state === "failed");

/**
 * Whether what ran out may have left a second copy's worth of work running on the server: a step left
 * running (a root task past its own limit), or the whole budget of an operation whose work is a root
 * task, which the helper may still be waiting on. Nothing records that unit stopping, so neither is
 * given more time beside it.
 */
const leftRunning = (timeout, operation) => timeout.phase !== "queued" && (timeout.stillRunning === true || (timeout.scope === "operation" && operation?.runsRootTask === true));

/** The job-log step for a timeout: which limit ran out, and how long the job had run by then. */
function timeoutStep(timeout) {
  if (timeout.phase === "queued") return `Waited ${formatDuration(timeout.elapsedMs)} behind other work and never started`;
  if (timeout.scope === "operation") return `Used its whole ${formatDuration(timeout.budgetMs)}; BoxPilot stopped waiting after ${formatDuration(timeout.elapsedMs)}`;
  return `${timeout.step ?? "One step"} ran out of its ${formatDuration(timeout.budgetMs)}${timeout.stillRunning ? " and may still be running" : ""}; the job had run for ${formatDuration(timeout.elapsedMs)}`;
}

/**
 * The health-alert condition for a job log BoxPilot could not open (M30.1). One for the server,
 * whichever job hit it: the helper writes every log the same way, so one it cannot read is rarely
 * alone, and the owner needs one push, not one per job.
 */
export const jobLogAlertKey = "joblog.unreadable";
/** A job whose log was written but could not be read; it carries a failed "log" step. */
export const logUnreadable = (job) => (job?.steps ?? []).some((step) => step.name === "log" && step.state === "failed");

/** What stood in the way, as the end of a sentence: "permission denied (the log folder is mode 700)". */
function unreadableReason(status) {
  const reason = status?.code === "EACCES" || status?.code === "EPERM" ? "permission denied"
    : status?.code === "ENOTFILE" ? "it is not a file" : `error ${status?.code ?? "unknown"}`;
  const blocking = status?.blocking;
  return blocking && Number.isInteger(blocking.mode) ? `${reason} (the log ${blocking.what} is mode ${blocking.mode.toString(8)})` : reason;
}

/**
 * The words a failed operation uses when it did undo its partial changes. Never the bare word
 * "rollback": the errors that carry it mostly say the rollback failed ("automatic rollback also
 * failed", "failed exact rollback validation"), and those used to be recorded as undone.
 */
const undoneWords = /was rolled back|\bthe previous (?:image|one|configuration) was restored|\bthe version it was on was restored|cleanup completed|was unchanged/i;

/**
 * Whether a failed operation undid its partial changes: true, false, or null when it did not say.
 * An operation that tries to roll back says which in `rolledBack` (carried through the helper's
 * reply); one that does not is read by the words above, unless something in it also failed.
 */
function rollbackOutcome(error) {
  if (typeof error?.rolledBack === "boolean") return error.rolledBack;
  const message = String(error?.message ?? "");
  return undoneWords.test(message) && !/also failed/i.test(message) ? true : null;
}

/** One condition per operation and subject: a nightly backup that cannot record is one alert, not one a night. */
function recordAlertKey(job) {
  const subject = job.parameters?.id ?? job.parameters?.name ?? null;
  return `record.failed:${job.type.slice(3)}${typeof subject === "string" && subject ? `:${subject.slice(0, 64)}` : ""}`;
}

/** The agent that staged a job (M45.5), held to plain bounded text: a name another person chose. */
function agentOrigin(origin) {
  if (!origin || typeof origin !== "object") return null;
  const text = (value, max) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "");
  const agentId = text(origin.agentId, 64);
  const runId = text(origin.runId, 64);
  if (!agentId || !runId) return null;
  return { agentId, agentName: text(origin.agentName, 80) || "An agent", runId };
}

export function createJobService(store, helper, {
  // Which of an app's environment values are secrets, from its manifest (catalog/index.mjs
  // secretEnvNamesLookup). An app's password or API token arrives nested inside values.env, where
  // only the manifest can say which entry it is; secretPaths asks this for it.
  secretEnvNamesFor = async () => [],
  jobLog = null,
  operationRecordHooks = {},
  operationPrepareHooks = {},
  // A value a prepare hook pins at staging that can change while the job waits for approval (the
  // model agents use, M37) is pinned again here, on the staged parameters, as the job is approved.
  operationApprovalHooks = {},
  // An operation whose tier depends on what it acts on names a hook that answers that tier from its
  // validated parameters: installing an app its manifest calls high risk is high. The job is staged
  // and approved at the higher of the two, never lower than the operation's own.
  operationRiskHooks = {},
  onOperationSettled = (_job) => {},
  // The health-alert ledger (raise/clear). A result that could not be saved is announced through it.
  alerts = null,
  now = () => Date.now(),
  secretTtlMs = stagedSecretTtlMs,
  approvalMaxAge = approvalMaxAgeMs,
  version = productVersion,
  // How long a change the helper turned away unstarted, because BoxPilot was restarting, waits for
  // it to come back before it is sent again (sweep 5), and how often it looks.
  helperReturnMs = 10 * 60_000,
  helperPollMs = 5_000,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
} = {}) {
  // Announcing never holds up or fails the job: the ledger may wait on a notification target.
  const tell = (call) => { try { Promise.resolve(call()).catch(() => {}); } catch { /* the job's outcome stands */ } };

  /**
   * Registry ops with durable evidence record it web-side, and a failed record fails the job. The
   * operation itself did run, so the job says which half failed, and the owner hears about it once
   * per operation until a later run records cleanly - with or without a notification target.
   */
  async function recordResult(job, result) {
    const hook = operationRecordHooks[job.type.slice(3)];
    if (!hook) return;
    try {
      await hook(job, result);
    } catch (error) {
      store.addJobStep(job.id, "record", "failed", `The operation ran, but BoxPilot could not save its result: ${error.message}`.slice(0, 500));
      const subject = job.parameters?.id ?? job.parameters?.name ?? null;
      const label = `${job.title}${typeof subject === "string" && subject ? ` (${subject})` : ""}`;
      if (alerts) tell(() => alerts.raise({ key: recordAlertKey(job), title: `Result not saved: ${label}`, message: `${label} ran, but BoxPilot could not save what it did: ${asSentence(error.message)} Pages that show it may be out of date until it runs again. The job log is in Activity.`, priority: "high" }));
      throw error;
    }
    if (alerts) tell(() => alerts.clear(recordAlertKey(job)));
  }
  // Secret parameters (share passwords) staged with a job live here until it runs; they are
  // never written to SQLite or the job log. A restart forgets them and the job must be re-staged.
  const stagedSecrets = new Map();
  // Result fields an operation shows once (its oneTimeFields: Zulip's single-use organization
  // link) wait here for the person who ran the job, for a quarter of an hour. They are never
  // written to SQLite; the stored result says only which fields were given (`oneTime`).
  const oneTimeResults = new Map();
  const oneTimeTtlMs = 15 * 60_000;
  function splitOneTime(job, result) {
    const fields = job.type.startsWith("op:") ? registry.get(job.type.slice(3))?.oneTimeFields ?? [] : [];
    if (!fields.length || !result || typeof result !== "object" || Array.isArray(result)) return result;
    const stored = { ...result };
    const kept = {};
    for (const field of fields) if (Object.hasOwn(stored, field)) { kept[field] = stored[field]; delete stored[field]; }
    if (!Object.keys(kept).length) return stored;
    oneTimeResults.set(job.id, { value: kept, createdBy: job.createdBy, expiresAt: now() + oneTimeTtlMs });
    return { ...stored, oneTime: Object.keys(kept) };
  }
  /** Forget what nobody came back for. Swept every minute with the staged secrets, not only when someone asks. */
  function pruneOneTime() {
    for (const [key, entry] of oneTimeResults) if (entry.expiresAt <= now()) oneTimeResults.delete(key);
  }
  /** What a job showed once, to the person who ran it, the first time they ask; null after that. */
  function takeOneTime(jobId, callerId) {
    pruneOneTime();
    const entry = oneTimeResults.get(jobId);
    if (!entry || !callerId || entry.createdBy !== callerId) return null;
    oneTimeResults.delete(jobId);
    return entry.value;
  }

  /**
   * Decide how a job must be approved for this session (ADR-001 risk tiers).
   * Pure with respect to the store except reading the approval-mode setting.
   */
  function approvalPolicy(job, session = null) {
    const mode = normalizeApprovalMode(store.getSetting?.("approvalMode", null) ?? process.env.BOXPILOT_APPROVAL_MODE ?? defaultApprovalMode);
    const registered = job.type.startsWith("op:") ? registry.get(job.type.slice(3)) : null;
    let confirmText = null;
    try { confirmText = registered?.confirm ? registered.confirm(job.parameters ?? {}) ?? null : null; } catch { confirmText = null; }
    const expiresAt = job.recovery?.approvalExpiresAt ?? null;
    const expired = Boolean(expiresAt && Date.parse(expiresAt) <= now());
    return { expiresAt, expired, minimumRole: registered?.minimumRole ?? null, confirmText: typeof confirmText === "string" && confirmText ? confirmText : null, mode, ...approvalRequirement({ jobType: job.type, atLeast: job.risk ?? null, mode, elevatedUntil: session?.elevatedUntil ?? null, now: () => new Date(now()) }) };
  }

  /**
   * @param {string} jobId
   * @param {string} ownerId
   * @param {string | { password?: string, confirmText?: string, passwordVerified?: boolean, session?: { tokenHash?: string, elevatedUntil?: string | null, owner?: { role?: string } } }} approval
   *   A bare string is treated as a password (legacy callers).
   */
  async function prepareApproval(jobId, ownerId, approval = {}) {
    const { password = null, session = null, confirmText = null, passwordVerified = false } = typeof approval === "string" ? { password: approval } : approval ?? {};
    const owner = store.findOwnerById(ownerId);
    if (!owner) throw Object.assign(new Error("Wrong password"), { code: "wrong_password" });
    const passwordProvided = typeof password === "string" && password.length > 0;
    const job = store.getJob(jobId);
    if (!job) throw new Error("Job not found");
    const approverRole = session?.owner?.role ?? owner.role ?? "owner";
    if (job.createdBy !== ownerId && approverRole !== "owner") throw new Error("Job not found");
    // The job first, then the password (M50): a wrong guess at someone else's job used to count. The
    // route checks the password through the sign-in throttle and says so; this is for callers that did not.
    if (passwordProvided && !passwordVerified) {
      if (password.length > 256) throw Object.assign(new Error("Wrong password"), { code: "wrong_password" });
      const gate = throttle.check([`user:${owner.id}`]);
      if (gate.blocked) throw Object.assign(new Error(`Too many wrong passwords. Try again in ${Math.ceil(gate.retryAfterMs / 1000)} s`), { code: "wrong_password" });
      const ok = await verifyPassword(password, owner.passwordHash);
      throttle.record([`user:${owner.id}`], ok);
      if (!ok) throw Object.assign(new Error("Wrong password"), { code: "wrong_password" });
    }
    const policy = approvalPolicy(job, session);
    if (policy.expired) {
      expireSecretJob(job);
      throw Object.assign(new Error("This approval expired after 30 minutes. Close it and stage the operation again with its credentials."), { code: "approval_expired" });
    }
    if (policy.passwordRequired && !passwordProvided) throw Object.assign(new Error(`Enter the owner password: ${policy.tier}-risk job needs the owner password`), { code: "password_required" });
    const role = session?.owner?.role ?? owner.role ?? "owner";
    if (role === "viewer" || role === "disabled") throw new Error("Viewers cannot approve jobs");
    if (policy.tier === "high" && role !== "owner") throw new Error("Only the owner can approve high-risk jobs");
    if (policy.minimumRole === "owner" && role !== "owner") throw new Error("Only the owner can approve this job");
    const registeredOperation = job.type.startsWith("op:") ? registry.get(job.type.slice(3)) : null;
    if (!registeredOperation) throw new Error("Job type is not supported by this executor");
    // BoxPilot's own plumbing is refused at staging (sweep 3); one staged before then is withdrawn here.
    if (registeredOperation.internal) {
      withdraw(job, `${internalRefusal(registeredOperation)}, never as a job.`, "job.internal.withdrawn");
      throw Object.assign(new Error(`${internalRefusal(registeredOperation)}, so this job was cancelled. Nothing ran.`), { code: "operation_internal" });
    }
    // Staged for a server that has moved on (an update to a version already running): approving it
    // would do nothing or harm, so it is cancelled with the reason instead of run (M36).
    const superseded = supersededReason(job, registeredOperation);
    if (superseded) {
      withdraw(job, `Superseded: ${superseded}.`, "job.superseded");
      throw Object.assign(new Error(`${superseded}, so BoxPilot cancelled it. Nothing ran.`), { code: "job_superseded" });
    }
    let parameters = restoreSecrets(job.parameters ?? {}, stagedSecrets.get(jobId)?.values);
    // A placeholder still present, anywhere, means the staged copy is gone (the service restarted):
    // refuse rather than run with the literal text "[secret]" as a password or an app's token.
    if (placeholderPaths(parameters).length) throw new Error("The credentials staged with this job are no longer available (the service restarted); stage it again");
    if (operationApprovalHooks[registeredOperation.id]) parameters = await operationApprovalHooks[registeredOperation.id](parameters);
    const parameterError = registry.validate(registeredOperation.id, parameters);
    if (parameterError) throw new Error(`Job parameters are no longer valid: ${parameterError}`);
    // The tier is asked again here, of the parameters that will run (M72). It was fixed at staging,
    // and a job waits up to a week: what a risk hook reads (the addresses BoxPilot serves on, the
    // network interfaces, the accounts in /etc/passwd, an app manifest's risk) can change meanwhile,
    // and an approval hook can rewrite what runs. An operator's medium job whose target became high
    // was approved by the operator alone, with no password. It can only go up, never down.
    const tier = higherTier(policy.tier, await effectiveRisk(registeredOperation.id, parameters));
    const raised = tier !== policy.tier;
    const requirement = raised ? approvalRequirement({ jobType: job.type, atLeast: tier, mode: policy.mode, elevatedUntil: session?.elevatedUntil ?? null, now: () => new Date(now()) }) : policy;
    if (raised && tier === "high" && role !== "owner") throw new Error(`Only the owner can approve this: ${registeredOperation.title} is high risk now`);
    if (raised && requirement.passwordRequired && !passwordProvided) throw Object.assign(new Error(`Enter the owner password: ${registeredOperation.title} is ${tier} risk now`), { code: "password_required" });
    // Only once the approver is allowed to approve this job, at the tier it has now: the password used
    // to unlock the elevated window before the role was looked at, so an operator demoted to viewer
    // who still had a job of their own staged got a session marked unlocked out of an approval that
    // was then refused. The /elevate route has always refused a viewer; this is the same rule at the
    // other door.
    let elevatedUntil = session?.elevatedUntil ?? null;
    if (passwordProvided && session?.tokenHash && typeof store.elevateSession === "function") {
      elevatedUntil = store.elevateSession(session.tokenHash, new Date(now() + elevationTtlMs)) ?? elevatedUntil;
    }
    if (policy.confirmText && confirmText !== policy.confirmText) throw new Error(`Type ${policy.confirmText} to confirm this ${tier}-risk job`);
    const approvalMethod = passwordProvided ? "password" : requirement.elevated && tier === "high" ? "elevated" : "confirm";
    // An operation that restarts (or reboots) BoxPilot must not start while another job is mid-run:
    // the restart would cut that job off and leave it marked interrupted, its work half-done. The
    // update job is still awaiting_approval here, so it is not yet in the active list itself. This is
    // a best-effort guard against the common case (approving an update while a job is visibly
    // running), not a lock against a job that starts in the same instant. Restarting BoxPilot's own
    // unit from Services is the same restart by another door. An operation whose restart is drained
    // (package updates, KVM) is not guarded: its restart waits for the work running beside it to
    // finish, a change sent while it restarts is sent again once BoxPilot is back (sweep 5), and
    // refusing it sent the nightly 03:00 updates away behind the 03:00 backup, every night.
    if ((registeredOperation.restartsService === true || restartsBoxPilot(registeredOperation.id, parameters)) && typeof store.listActiveJobs === "function") {
      const running = store.listActiveJobs().filter((other) => other.id !== jobId);
      if (running.length) {
        const names = running.map((other) => other.title).join(", ");
        throw new Error(`Wait for ${running.length === 1 ? "a running job" : `${running.length} running jobs`} to finish first: ${names}. "${registeredOperation.title}" restarts BoxPilot and would interrupt ${running.length === 1 ? "it" : "them"}.`);
      }
    }
    // The budget this job runs under: the operation's own, or the larger one it was staged with by
    // "Try again with more time" (M30.3), re-checked against the registry here.
    const budgetMs = budgetFor(registeredOperation, job.recovery?.budgetMs ?? null);
    const execution = {
      operation: registeredOperation.id,
      parameters,
      timeoutMs: budgetMs,
      // Sent to the helper only when it differs, so an older helper still runs every normal job.
      ...(budgetMs !== registeredOperation.timeoutMs ? { budgetMs } : {}),
      applying: `Running ${registeredOperation.title}`,
      applied: `${registeredOperation.title} finished`,
      verified: `${registeredOperation.title} completed`,
      failed: `${registeredOperation.title} failed; review the recorded error and job log`,
      validate: () => true,
    };
    // The transition is the atomic guard against a double approval; record evidence only once it succeeded.
    store.transitionJob(jobId, "awaiting_approval", "applying");
    // The record says the tier it was approved at, and that it was not the one it was staged at.
    if (raised) store.addJobStep(jobId, "checkpoint", "completed", `${tier[0].toUpperCase()}${tier.slice(1)} risk now: staged at ${policy.tier}, raised when it was approved because what it acts on changed.`);
    store.addApproval(jobId, ownerId, { method: approvalMethod, tier });
    store.recordAudit("job.approved", { actorId: ownerId, subjectId: jobId, details: { type: job.type, tier, method: approvalMethod, ...(raised ? { stagedAt: policy.tier } : {}) } });
    store.addJobStep(jobId, "approval", "completed", `Approved by ${owner.username} (${tier} risk, ${approvalMethod})`);
    store.addJobStep(jobId, "apply", "running", execution.applying);
    return { job, owner, execution, approval: { tier, method: approvalMethod, elevatedUntil } };
  }

  /**
   * M30.1, the M27.4 canary on every job: the helper has finished writing this job's log, so can
   * this process open it? An open and an fstat, not a read. A log it cannot open is said on the
   * job, where an empty log used to read as "This job recorded no output", and raised once for
   * the server; the next log that opens clears it. A job that printed nothing has no file, which
   * is neither: it proves nothing about the next one. A reader without `check` skips all of this.
   */
  async function confirmLogReadable(jobId) {
    if (typeof jobLog.check !== "function") return true;
    let status;
    try { status = await jobLog.check(jobId); } catch { return true; }
    if (status?.state === "readable") {
      if (alerts) tell(() => alerts.clear(jobLogAlertKey));
      return true;
    }
    if (status?.state !== "unreadable") return true;
    const reason = unreadableReason(status);
    store.addJobStep(jobId, "log", "failed", `BoxPilot could not open this job's output: ${reason}. The job itself ran; its output is not shown here.`.slice(0, 500));
    const title = store.getJob(jobId)?.title ?? "A job";
    if (alerts) tell(() => alerts.raise({ key: jobLogAlertKey, title: "Job output cannot be read", message: `BoxPilot's admin service wrote the output of ${title}, but BoxPilot could not open it: ${reason}. Jobs still run; their output is missing from Activity until the admin service writes a log BoxPilot can read. The “BoxPilot's admin service” check on Repair says what to fix.`, priority: "high" }));
    return false;
  }

  /** Move the live job log (written by root-side processes) into SQLite and remove the file. */
  async function persistJobOutput(jobId) {
    if (!jobLog) return;
    try {
      if (!await confirmLogReadable(jobId)) return;
      const { text, exists } = await jobLog.read(jobId, 0);
      if (exists && typeof store.saveJobOutput === "function") {
        store.saveJobOutput(jobId, text);
        // The runtime directory belongs to root. The helper verifies the full durable copy before
        // unlinking, and keeps incomplete and truncated logs. A failed job's log goes too once it is
        // saved whole (it stayed in /run until reboot), unless the job ran out of time with work that
        // may still be writing to it.
        const finished = store.getJob(jobId);
        if (finished?.state === "completed" || (finished?.state === "failed" && !mayStillBeRunning(finished.timeout))) await helper.request("job.output.release", { jobId }, { timeoutMs: 10_000 });
      }
    } catch { /* output is best-effort */ }
  }

  /**
   * The job's timeout record, when the operation ran out of time (M30.3): which budget, how long it
   * had run, how far its log got, and whether "Try again with more time" is on offer. Null for any
   * other failure. More time is offered when the operation declares a larger maximum, the job did
   * not already have it, the work had started (a job that never left the queue needs the queue to
   * clear, not more time), and its parameters hold no secrets, which are gone once it has run.
   */
  async function timeoutRecordFor(job, execution, error, startedAt) {
    const timeout = timeoutOf(error);
    if (!timeout) return null;
    const operation = registry.get(job.type.slice(3));
    // A step left running (a root task past its own budget) is not offered more time: the retry
    // would start a second copy beside the first, with no lane between them.
    const moreTimeMs = timeout.phase === "queued" || leftRunning(timeout, operation) || placeholderPaths(job.parameters ?? {}).length ? null : nextBudgetMs(operation, execution.timeoutMs);
    let log = "";
    try { log = jobLog ? (await jobLog.read(job.id, 0))?.text ?? "" : ""; } catch { /* the record stands without it */ }
    return jobTimeoutRecord(timeout, { elapsedMs: now() - startedAt, log, moreTimeMs });
  }

  /**
   * Whether the helper never started what it was sent: it turned it away because BoxPilot was
   * restarting (helper_restarting), or there was no helper to send it to (helper_unavailable, between
   * a helper restart's stop and its start). Nothing ran either way. Anything else - a failure, a
   * connection lost after sending - may have run, and is never sent again.
   */
  const notStarted = (error) => error?.code === "helper_restarting" || error?.code === "helper_unavailable";

  /**
   * Wait for BoxPilot's helper to be back from a restart, for at most helperReturnMs: it answers, and
   * no longer says it is restarting (its runtime read, self-restart.mjs). True once it is back.
   */
  async function helperBack() {
    const deadline = now() + helperReturnMs;
    for (;;) {
      await sleep(helperPollMs);
      try {
        const runtime = await helper.request("system.runtime.inspect", {}, { timeoutMs: 10_000 });
        if (runtime?.selfRestart?.restarting !== true) return true;
      } catch { /* not there yet */ }
      if (now() >= deadline) return false;
    }
  }

  async function executePrepared({ job, owner, execution }) {
    const jobId = job.id;
    const startedAt = now();
    let refreshed = false;
    const refreshEvidence = async () => {
      if (refreshed) return;
      refreshed = true;
      // Invalidate before publishing terminal state so a UI refresh sees new evidence.
      try { await onOperationSettled(job); } catch { /* preserve the operation's actual outcome */ }
    };
    // Waiting behind other work in the helper's queue is said on the job, and so is leaving it: the
    // operation's budget starts there, and a flow watching this job counts its step's time from then.
    const note = (state, detail) => { try { store.addJobStep(jobId, "queue", state, detail); } catch { /* the job's outcome stands */ } };
    const queue = {
      onQueued: () => note("waiting", "Waiting for earlier work on the server to finish; its time limit starts when it begins"),
      onStarted: () => note("completed", "Started once the earlier work had finished"),
    };
    const send = () => (execution.run
      ? execution.run()
      : execution.timeoutMs
        ? helper.request(execution.operation, execution.parameters, { timeoutMs: execution.timeoutMs, jobId, ...(execution.budgetMs ? { budgetMs: execution.budgetMs } : {}), ...queue })
        : helper.request(execution.operation, execution.parameters, { jobId, ...queue }));
    /**
     * Sent; and, when the helper never started it because BoxPilot was restarting (sweep 5), sent
     * again once, when BoxPilot is back. An automation's next step used to be refused in the moment
     * between its last step and the restart, and the automation stopped there. While it waits the job
     * says so as a queue wait, which a flow watching it reads as not lost, and which a restart of the
     * web side in the meantime reads as never started (state.recoverInterruptedJobs).
     */
    const sendOnceBack = async () => {
      try {
        return await send();
      } catch (error) {
        if (execution.run || !notStarted(error)) throw error;
        note("waiting", error.code === "helper_restarting" ? "BoxPilot is restarting, so this has not started; it is sent again once BoxPilot is back" : "BoxPilot's admin service is not answering, so this has not started; it is sent again once it is back");
        if (!await helperBack()) throw Object.assign(new Error(`BoxPilot was not back within ${formatDuration(helperReturnMs)}, so this did not start and nothing was changed. Run it again once BoxPilot is back.`), { code: error.code, worded: true });
        // From here it may start: a web restart now reads it as cut off, never as never started.
        note("completed", "Sent again now that BoxPilot is back");
        return send();
      }
    };
    try {
      const result = splitOneTime(job, await sendOnceBack());
      store.transitionJob(jobId, "applying", "verifying", { result });
      store.addJobStep(jobId, "apply", "completed", execution.applied);
      if (!execution.validate(result)) throw new Error(execution.run ? "Operation returned an invalid result" : "BoxPilot's admin service returned an invalid operation result");
      // Registry ops with durable evidence record it web-side; a failed record fails the job.
      if (job.type.startsWith("op:")) await recordResult(job, result);
      store.addJobStep(jobId, "verify", "completed", execution.verified);
      await refreshEvidence();
      const completed = store.transitionJob(jobId, "verifying", "completed", { result });
      store.recordAudit("job.completed", { actorId: owner.id, subjectId: jobId, details: { type: job.type } });
      await persistJobOutput(jobId);
      return completed;
    } catch (error) {
      stagedSecrets.delete(jobId);
      await refreshEvidence();
      const current = store.getJob(jobId);
      if (["applying", "verifying"].includes(current?.state)) {
        // Only the operation itself can run out of time; a record hook failing afterwards cannot.
        const timeout = current.state === "applying" && job.type.startsWith("op:") ? await timeoutRecordFor(job, execution, error, startedAt) : null;
        // A step's own limit comes with the operation's sentence (what it undid); the whole budget
        // running out has no such sentence, so it gets one saying what is known.
        // The admin service not answering is said in the same words the pages use (M89), never the
        // socket's own text; a sentence this file already wrote about it stands.
        const unanswered = error?.worded ? null : helperFailure(error, { doing: "run" });
        const message = timeout && (mayStillBeRunning(timeout) || timeout.phase === "queued") ? timeoutMessage(job.title, timeout) : unanswered?.error ?? error.message;
        if (timeout) store.addJobStep(jobId, "timeout", "reached", timeoutStep(timeout).slice(0, 500));
        // The step that failed is the one that was running. A failure while applying used to be
        // written as "verify failed" beside an "apply running" nothing ever closed, so the job's
        // steps said the operation was still going while the job said it had failed; verify never
        // ran at all. Applying ends as failed, with the operation's own sentence; verifying (a
        // record that could not be saved) ends verify.
        if (current.state === "applying") store.addJobStep(jobId, "apply", "failed", (timeout ? `${job.title} ran out of time` : unanswered ? `${job.title}: ${message}` : `${job.title} failed: ${message}`).slice(0, 500));
        else store.addJobStep(jobId, "verify", "failed", execution.failed);
        const rolledBack = rollbackOutcome(error);
        if (rolledBack === true) store.addJobStep(jobId, "rollback", "completed", "The operation undid its partial changes before failing; existing data was preserved");
        else if (rolledBack === false) store.addJobStep(jobId, "rollback", "failed", "The operation tried to undo its partial changes and could not; check what it changed before running it again");
        // Which way the admin service failed to answer, for the browser to read rather than the
        // words (M89): a batch of fixes stops on it instead of sending the next into the same silence.
        const helperCode = helperErrorCode(error) ?? (error?.code === "helper_restarting" ? "helper_restarting" : null);
        store.transitionJob(jobId, current.state, "failed", { error: message, ...(timeout ? { timeout } : {}), ...(helperCode ? { recovery: { helperCode } } : {}) });
      }
      store.recordAudit("job.failed", { actorId: owner.id, subjectId: jobId, details: { type: job.type } });
      await persistJobOutput(jobId);
      throw error;
    } finally {
      stagedSecrets.delete(jobId);
    }
  }

  async function approveAndRun(jobId, ownerId, approval) {
    return executePrepared(await prepareApproval(jobId, ownerId, approval));
  }

  async function approveAndStart(jobId, ownerId, approval) {
    const prepared = await prepareApproval(jobId, ownerId, approval);
    void executePrepared(prepared).catch(() => {});
    return store.getJob(jobId);
  }

  /**
   * Stage a job for any registered, non-read-only operation. Approval and execution are generic.
   *
   * `budgetMs` stages it with more time than normal (M30.3; the registry decides whether it counts),
   * and `rerunOf` / `retryOf` name the job this one runs again: after a restart cut it off (M30.2),
   * or after it ran out of time. They are kept on the record so each run links to the one before.
   */
  async function createOperationJob(operationId, parameters, ownerId, { role = "owner", budgetMs = null, rerunOf = null, rerunNeverStarted = false, retryOf = null, origin = null } = {}) {
    const operation = registry.get(operationId);
    if (!operation) throw new Error("Operation not found");
    // BoxPilot's own plumbing runs through the helper when BoxPilot calls it, never as a job: not
    // from a card, a flow, a schedule or the operations route, whoever asks (sweep 3).
    if (operation.internal) throw Object.assign(new Error(internalRefusal(operation)), { code: "operation_internal" });
    if (role === "viewer" || role === "disabled") throw new Error("Viewers cannot stage operations");
    if (operation.risk === "high" && role !== "owner") throw new Error("Only the owner can stage high-risk operations");
    if (operation.minimumRole === "owner" && role !== "owner") throw new Error("Only the owner can stage this operation");
    if (operation.readOnly) throw new Error("Read-only operations run directly; they are not staged as jobs");
    // Prepare hooks pin server-derived expectations (recorded evidence, live revisions) into
    // the staged parameters, so the browser only ever names the subject.
    if (operationPrepareHooks[operationId]) parameters = await operationPrepareHooks[operationId](parameters ?? {});
    const parameterError = registry.validate(operationId, parameters ?? {});
    if (parameterError) throw new Error(parameterError);
    const tier = await effectiveRisk(operationId, parameters);
    if (tier === "high" && role !== "owner") throw new Error(`Only the owner can stage this: ${operation.title} is high risk here`);
    // Every secret, top-level or an app's own inside values.env, is staged in memory and the record
    // keeps a placeholder, so the controller database - and every backup of it - never holds one.
    const { stored: persisted, secrets } = splitSecrets(parameters ?? {}, await secretPaths(operation, parameters ?? {}, { secretEnvNamesFor }));
    const approvalExpiresAt = secrets.length ? new Date(now() + secretTtlMs).toISOString() : null;
    const budget = budgetFor(operation, budgetMs);
    const job = store.createJob({
      type: `op:${operationId}`,
      title: operation.title,
      risk: tier,
      parameters: persisted,
      recovery: {
        ...(approvalExpiresAt ? { approvalExpiresAt } : {}),
        ...(budget !== operation.timeoutMs ? { budgetMs: budget } : {}),
        ...(typeof rerunOf === "string" && rerunOf ? { rerunOf } : {}),
        ...(typeof retryOf === "string" && retryOf ? { retryOf } : {}),
        // M45.5: an agent staged it, in its maker's name; the record names the agent and its run.
        ...(agentOrigin(origin) ? { agent: agentOrigin(origin) } : {}),
        reason: operation.description || `${operation.title} is ${operation.risk} risk.`,
        manual: "If it fails, open the job's log in Activity to see why, then run it again.",
      },
      createdBy: ownerId,
      initialSteps: [
        { name: "preflight", state: "completed", detail: "Checked what was asked for." },
        { name: "checkpoint", state: "completed", detail: `${tier[0].toUpperCase()}${tier.slice(1)} risk. Done by BoxPilot's admin service.` },
        ...(typeof rerunOf === "string" && rerunOf ? [{ name: "rerun", state: "completed", detail: `Ran again after BoxPilot restarted. The first run, job ${rerunOf}, ${rerunNeverStarted ? "never started" : "was cut off"}.` }] : []),
        ...(typeof retryOf === "string" && retryOf ? [{ name: "retry", state: "completed", detail: `Trying again with more time. The last run, job ${retryOf}, ran out of time.` }] : []),
        ...(agentOrigin(origin) ? [{ name: "agent", state: "completed", detail: `${agentOrigin(origin).agentName} asked for this in its run ${agentOrigin(origin).runId}` }] : []),
        ...(budget !== operation.timeoutMs ? [{ name: "budget", state: "completed", detail: `Allowed ${formatDuration(budget)} instead of the usual ${formatDuration(operation.timeoutMs)}` }] : []),
      ],
    });
    if (secrets.length) stagedSecrets.set(job.id, { values: secrets, expiresAt: Date.parse(approvalExpiresAt) });
    return job;
  }

  /**
   * "Try again with more time" (M30.3): stage the same operation, with the same parameters, again,
   * with twice the budget that ran out, up to the operation's declared maximum. It is staged, not
   * run: it goes through the same approval, at the same tier, as any other job, by whoever asks.
   */
  async function retryWithMoreTime(jobId, ownerId, { role = "owner" } = {}) {
    const job = store.getJob(jobId);
    if (!job || (job.createdBy !== ownerId && role !== "owner")) throw new Error("Job not found");
    const operation = job.type.startsWith("op:") ? registry.get(job.type.slice(3)) : null;
    const refuse = (message) => Object.assign(new Error(message), { code: "more_time_refused" });
    if (!operation || job.state !== "failed" || !job.timeout) throw refuse("Only a job that ran out of time can be tried again with more time");
    if (job.timeout.phase === "queued") throw refuse("This job never started: it waited behind other work. Run it again once that work has finished.");
    // The step that ran out was left running on the server; a second copy would run beside it.
    if (leftRunning(job.timeout, operation)) throw refuse(`${job.timeout.step ?? job.title} may still be running on the server, so it was not started a second time beside itself. Run it again once that has finished.`);
    if (placeholderPaths(job.parameters ?? {}).length) throw refuse("This job was given passwords, and BoxPilot does not keep them after a job runs. Start it again from where you started it.");
    const budgetMs = nextBudgetMs(operation, budgetFor(operation, job.recovery?.budgetMs ?? null));
    if (!budgetMs) throw refuse(operation.maxTimeoutMs ? `${operation.title} already had the most time it can have, ${formatDuration(operation.maxTimeoutMs)}.` : `${operation.title} cannot be given more time.`);
    const retry = await createOperationJob(operation.id, job.parameters ?? {}, ownerId, { role, budgetMs, retryOf: job.id });
    store.addJobStep(job.id, "retry", "staged", `Staged again with ${formatDuration(budgetMs)} as job ${retry.id}`);
    store.recordAudit("job.more-time", { actorId: ownerId, subjectId: retry.id, details: { type: job.type, retryOf: job.id, budgetMs } });
    return retry;
  }

  /**
   * The tier a job for this operation and these (prepared) parameters is staged at: the operation's
   * own, or higher where its risk hook says what it acts on is riskier. Null for an unknown operation.
   * Schedules and flows ask before they store a step, since an unattended run cannot be high.
   */
  async function effectiveRisk(operationId, parameters = {}) {
    const operation = registry.get(operationId);
    if (!operation) return null;
    return operationRiskHooks[operationId] ? higherTier(operation.risk, await operationRiskHooks[operationId](parameters ?? {})) : operation.risk;
  }

  /** Apply the operation's prepare hook without staging — the scheduler validates with it. */
  async function prepareParameters(operationId, parameters = {}) {
    return operationPrepareHooks[operationId] ? operationPrepareHooks[operationId](parameters ?? {}) : parameters ?? {};
  }

  /** Withdraw a job that is still awaiting approval (its creator, or the owner); staged secrets are dropped. */
  function cancelJob(jobId, ownerId, { role = "owner", reason = "Cancelled before approval" } = {}) {
    const job = store.getJob(jobId);
    if (!job || (job.createdBy !== ownerId && role !== "owner")) throw new Error("Job not found");
    if (job.state !== "awaiting_approval") throw new Error("Only jobs that are awaiting approval can be cancelled");
    store.transitionJob(jobId, "awaiting_approval", "cancelled", { error: reason });
    stagedSecrets.delete(jobId);
    store.recordAudit("job.cancelled", { actorId: ownerId, subjectId: jobId, details: { type: job.type, reason } });
    return store.getJob(jobId);
  }

  /** Why a staged job no longer has anything to do, from its operation's own rule, or null. */
  function supersededReason(job, operation = job?.type?.startsWith("op:") ? registry.get(job.type.slice(3)) : null) {
    if (typeof operation?.supersededWhen !== "function") return null;
    try { return operation.supersededWhen(job.parameters ?? {}, { version }) ?? null; } catch { return null; }
  }

  /** Cancel a job still awaiting approval on BoxPilot's own account, saying why on the job itself. */
  function withdraw(job, reason, action) {
    try {
      store.transitionJob(job.id, "awaiting_approval", "cancelled", { error: reason });
    } catch { return false; } // approved or cancelled in the meantime: nothing to withdraw
    stagedSecrets.delete(job.id);
    store.addJobStep(job.id, "cancelled", "completed", reason.slice(0, 500));
    store.recordAudit(action, { actorId: null, subjectId: job.id, details: { type: job.type, reason } });
    return true;
  }

  /**
   * Staged jobs nobody will approve (M36): one its operation says has been superseded - an update to
   * a version the server already runs - is cancelled with that reason; one that has waited longer
   * than `approvalMaxAge` is cancelled too, and the owner is told, once, through the ledger. Run at
   * startup, so an update that just landed clears the approvals it made pointless, and hourly.
   */
  function sweepStaleApprovals() {
    const swept = [];
    for (const job of store.listAwaitingApproval?.() ?? []) {
      // Staged before BoxPilot's own plumbing was refused as a job (sweep 3): it could still be approved.
      const operation = job.type?.startsWith("op:") ? registry.get(job.type.slice(3)) : null;
      if (operation?.internal) {
        if (withdraw(job, `${internalRefusal(operation)}, never as a job.`, "job.internal.withdrawn")) swept.push({ id: job.id, why: "internal" });
        continue;
      }
      const superseded = supersededReason(job);
      if (superseded) {
        if (withdraw(job, `Superseded: ${superseded}.`, "job.superseded")) swept.push({ id: job.id, why: "superseded", reason: superseded });
        continue;
      }
      const waited = now() - Date.parse(job.updatedAt ?? job.createdAt ?? "");
      if (!Number.isFinite(waited) || waited <= approvalMaxAge) continue;
      const days = Math.round(approvalMaxAge / 86_400_000);
      if (!withdraw(job, `Nobody approved it in ${days} days, so BoxPilot cancelled it. Nothing ran; stage it again if it is still wanted.`, "job.approval.lapsed")) continue;
      swept.push({ id: job.id, why: "lapsed" });
      if (alerts) tell(() => alerts.tell({ key: `approval.lapsed:${job.id}`, title: `Not approved in ${days} days: ${job.title}`, message: `${job.title} waited ${days} days for an approval, so BoxPilot cancelled it. Nothing ran. Stage it again from its page if it is still wanted.`, priority: "default" }));
    }
    return swept;
  }

  /**
   * "I have seen this failure" (M36): a failed job the owner or its creator has looked at stops
   * asking for attention on Home and Ops. It stays in Activity, failed, with who let it go.
   */
  function dismissFailure(jobId, ownerId, { role = "owner" } = {}) {
    const job = store.getJob(jobId);
    if (!job || (job.createdBy !== ownerId && role !== "owner")) throw new Error("Job not found");
    if (job.state !== "failed") throw new Error("Only a failed job can be dismissed");
    if (dismissed(job)) return job;
    const who = store.findOwnerById(ownerId)?.username ?? "someone";
    store.addJobStep(jobId, "dismissed", "completed", `Dismissed by ${who}. It stays here, but no longer asks for attention.`);
    store.recordAudit("job.dismissed", { actorId: ownerId, subjectId: jobId, details: { type: job.type } });
    return store.getJob(jobId);
  }

  /** Read-only: what approving this job would require for the given session, at the tier it was staged at. */
  function describeApproval(jobId, session = null) {
    const job = store.getJob(jobId);
    if (!job) return null;
    return approvalPolicy(job, session);
  }

  /**
   * The same, at the tier approving would ask for now (M94). prepareApproval re-checks the tier of a
   * waiting job (M72); when it rose, this answer used to keep the staged tier, so the approve dialog
   * hid the password field again and the owner could only withdraw the job and stage it anew.
   * `stagedTier` says what it was staged at. A risk hook that fails leaves the staged tier.
   */
  async function describeApprovalNow(jobId, session = null) {
    const policy = describeApproval(jobId, session);
    if (!policy) return null;
    const job = store.getJob(jobId);
    const operationId = job?.type?.startsWith("op:") ? job.type.slice(3) : null;
    const current = operationId && job?.state === "awaiting_approval" ? await effectiveRisk(operationId, job.parameters ?? {}).catch(() => null) : null;
    const tier = higherTier(policy.tier, current);
    if (tier === policy.tier) return { ...policy, stagedTier: policy.tier };
    return { ...policy, ...approvalRequirement({ jobType: job.type, atLeast: tier, mode: policy.mode, elevatedUntil: session?.elevatedUntil ?? null, now: () => new Date(now()) }), stagedTier: policy.tier };
  }

  function expireSecretJob(job) {
    stagedSecrets.delete(job.id);
    if (job.state !== "awaiting_approval") return;
    const reason = "Approval expired. Stage the operation again and re-enter its credentials.";
    store.transitionJob(job.id, "awaiting_approval", "cancelled", { error: reason });
    store.recordAudit("job.approval.expired", { actorId: null, subjectId: job.id, details: { type: job.type } });
  }

  /** Whether this job's secrets are staged in memory now. The stored-secret scrub leaves such a job alone. */
  const holdsStagedSecrets = (jobId) => stagedSecrets.has(jobId);

  /** Drop finished or expired secrets. Called once a minute, and expiry is also enforced at approval. */
  function pruneStagedSecrets() {
    // A single-use organization link nobody picked up is a secret too: it used to stay in memory
    // until someone next took one.
    pruneOneTime();
    let dropped = 0;
    for (const [jobId, record] of stagedSecrets) {
      const job = store.getJob(jobId);
      if (job?.state === "awaiting_approval" && record.expiresAt > now()) continue;
      stagedSecrets.delete(jobId); dropped += 1;
      if (job?.state === "awaiting_approval") expireSecretJob(job);
    }
    return dropped;
  }

  return { pruneStagedSecrets, holdsStagedSecrets, createOperationJob, retryWithMoreTime, approveAndRun, approveAndStart, describeApproval, describeApprovalNow, approvalPolicy, cancelJob, prepareParameters, effectiveRisk, sweepStaleApprovals, dismissFailure, supersededReason, takeOneTime, oneTimeHeld: () => oneTimeResults.size };
}
