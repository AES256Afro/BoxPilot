/**
 * Flows (M13.2, ADR-002): an ordered list of registered operations, run one after another.
 *
 * There is deliberately nothing here that is not already in the registry. Each step becomes an
 * ordinary job, created and approved through the same doors the scheduler uses, so the audit
 * trail shows the steps a person could have clicked in order rather than a blur with one name.
 * A flow answers for its riskiest step, high-risk operations cannot be put in one at all, and a
 * step that fails stops the chain: what ran stays run, each job record says what happened, and
 * nothing attempts an automatic unwind — a half-done flow the owner can read beats a rollback
 * that guesses.
 */
import { internalRefusal, maskSecrets, secretPaths } from "./ops/registry.mjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { registry as defaultRegistry, validateParameters } from "./ops/index.mjs";
import { computeNextRun, validateCadence } from "./scheduler.mjs";
import { holdsPlaceholder, isSinglePlaceholder, referencesIn, resolveValues, stepNamePattern } from "./flow-values.mjs";
import { asSentence } from "./health-alerts.mjs";
import { mountNamePattern } from "./tasks/storage.mjs";
import { mountpointFor } from "./backup-mount.mjs";
import { queuedCeilingMs } from "./helper-client.mjs";
import { mayStillBeRunning } from "./timeouts.mjs";
import { restartsBoxPilot } from "./ops/services.mjs";
import { logged } from "./logged-loop.mjs";
import { approvalModeOf } from "./ops/risk.mjs";
import { alertTriggers } from "./alert-triggers.mjs";

const nameLimit = 80;
const stepLimit = 10;
// One flow may run after another; a chain may be at most this many links, and the same number
// governs saving and running, so nothing that saves can silently not run.
const chainLimit = 8;
// Failures run() has already recorded on the flow, so a caller must not overwrite them with
// "skipped". Every stop-path throw in run() carries one of these prefixes; keep them in step.
const recordedRunFailure = /stopped at step|failed at step|lost sight of step/;
// What a run resumed after a restart says while it runs (recover() resumes a run only once).
const resumedMark = "resumed after BoxPilot restarted";
const riskOrder = { low: 0, medium: 1, high: 2 };

/** A job still waiting in the helper's queue behind other work: the job layer notes "queue" waiting, then completed. */
const waitingInQueue = (job) => (job.steps ?? []).filter((step) => step.name === "queue").at(-1)?.state === "waiting";

/** The highest tier any step carries; what the flow answers for. */
export function flowRisk(steps, registry = defaultRegistry) {
  let highest = "low";
  for (const step of steps ?? []) {
    const operation = registry.get?.(step.operationId) ?? null;
    const risk = operation?.risk ?? "low";
    if (riskOrder[risk] > riskOrder[highest]) highest = risk;
  }
  return highest;
}

/**
 * Why a flow definition is not acceptable, or null. Steps must be real, parameterised, and never high.
 * @param {{ name?: string, steps?: any[] }} [flow]
 * @param {typeof defaultRegistry} [registry]
 */
export function validateFlow({ name, steps } = {}, registry = defaultRegistry) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > nameLimit) return `name must be 1 to ${nameLimit} characters`;
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > stepLimit) return `steps must list 1 to ${stepLimit} operations`;
  const namesSoFar = new Set();
  for (const [index, step] of steps.entries()) {
    const label = `step ${index + 1}`;
    if (!step || typeof step.operationId !== "string") return `${label} must name an operation`;
    const operation = registry.get?.(step.operationId);
    if (!operation) return `${label}: ${step.operationId} is not a registered operation`;
    if (operation.internal) return `${label}: ${internalRefusal(operation)}`;
    // A read is never staged as a job (jobs.createOperationJob), so such a step saved and then
    // failed at its first run; the palette already left reads out.
    if (operation.readOnly) return `${label}: ${operation.title} only reads, and a flow's steps are changes`;
    if (operation.risk === "high") return `${label}: ${operation.title} is high risk and cannot be part of a flow (ADR-002)`;
    // A typed confirmation is a person promising they meant it, at approval; a flow approves its
    // steps itself, so such a step would be refused there on every run.
    if (typeof operation.confirm === "function") return `${label}: ${operation.title} asks you to type a confirmation each time, so it cannot be part of a flow`;
    const parameters = step.parameters ?? {};
    if (typeof parameters !== "object" || Array.isArray(parameters)) return `${label}: parameters must be an object`;
    // Secrets are checked by flowSecretProblem below, which can ask the catalog about an app's own.
    if (step.name !== undefined && step.name !== null) {
      if (typeof step.name !== "string" || !stepNamePattern.test(step.name)) return `${label}: a step name is lowercase letters, digits and dashes, 24 characters at most`;
      if (namesSoFar.has(step.name)) return `${label}: another step is already named ${step.name}`;
    }
    if (step.onFailure !== undefined && !["stop", "continue"].includes(step.onFailure)) return `${label}: onFailure is either stop or continue`;
    if (step.retry !== undefined && (!Number.isInteger(step.retry) || step.retry < 0 || step.retry > 3)) return `${label}: retry is 0 to 3 extra attempts`;
    if (step.when !== undefined) {
      if (!step.when || typeof step.when !== "object" || Array.isArray(step.when) || typeof step.when.value !== "string") return `${label}: a condition names the value it reads, as when.value`;
      const reads = referencesIn({ value: step.when.value });
      if (!isSinglePlaceholder(step.when.value)) return `${label}: when.value is exactly one {{ steps.name.field }} reference`;
      if (!namesSoFar.has(reads[0].step)) return `${label} reads steps.${reads[0].step}, which is not the name of an earlier step`;
      if (step.when.equals !== undefined && (typeof step.when.equals === "object" || typeof step.when.equals === "function")) return `${label}: when.equals compares against a plain value`;
    }
    // A reference can only look backwards: the step it reads must be named and already run.
    for (const reference of referencesIn(parameters)) {
      if (!namesSoFar.has(reference.step)) return `${label} reads steps.${reference.step}, which is not the name of an earlier step`;
    }
    if (typeof step.name === "string") namesSoFar.add(step.name);
    const problem = stepParameterProblem(operation, step.operationId, parameters, registry);
    if (problem) return `${label}: ${problem}`;
  }
  return null;
}

/**
 * What a step's parameters get wrong, or null. A value read from an earlier step does not exist yet,
 * so its field sits out save-time validation: the field is treated as optional and its value
 * withheld, everything else checked as usual. The resolved parameters go through the registry again
 * when the job is staged.
 */
function stepParameterProblem(operation, operationId, parameters, registry) {
  const placeholderFields = Object.keys(parameters).filter((key) => holdsPlaceholder(parameters[key]));
  if (placeholderFields.length === 0) return registry.validate?.(operationId, parameters) ?? null;
  const spec = operation.parameters ?? { fields: {} };
  for (const key of placeholderFields) {
    if (spec.exact !== false && !Object.hasOwn(spec.fields ?? {}, key)) return `${operation.title} does not accept parameter "${key}"`;
  }
  const relaxed = { ...spec, fields: Object.fromEntries(Object.entries(spec.fields ?? {}).map(([key, field]) => [key, placeholderFields.includes(key) ? { ...field, optional: true } : field])) };
  const checkable = Object.fromEntries(Object.entries(parameters).filter(([key]) => !placeholderFields.includes(key)));
  return validateParameters(relaxed, checkable, operation.title);
}

/**
 * Why these steps cannot be stored because one carries a secret, or null. A flow is stored, so a
 * credential written into a step would sit in the database, in every controller backup and
 * machine snapshot, and come back out of GET /flows - which a viewer can read. The palette that
 * hides secret fields from the form is a hint the API does not enforce; this is the check, for a
 * top-level password and an app's token in values.env alike (M29.1). It runs wherever validateFlow
 * does - create, edit, every run, and the shipped library - but it needs the catalog, so it waits.
 */
export async function flowSecretProblem(steps, { registry = defaultRegistry, secretEnvNamesFor = null } = {}) {
  for (const [index, step] of (Array.isArray(steps) ? steps : []).entries()) {
    const operation = registry.get?.(step?.operationId);
    if (!operation) continue;
    if ((await secretPaths(operation, step.parameters ?? {}, { secretEnvNamesFor })).length) return `step ${index + 1}: ${operation.title} needs a password or key each time, so it cannot be part of a flow`;
  }
  return null;
}

export function createFlowService({ store, jobs, secretEnvNamesFor = async () => [], registry = defaultRegistry, pollMs = 5000, maxStepMs = null, retryDelayMs = 30_000, now = () => new Date(), alerts = null, library = [], report = (message) => console.warn(message) }) {
  const running = new Set(); // flow ids mid-run; a flow must not lap itself
  // Step jobs this service started. A step that fails is the flow's to announce, as one condition
  // per flow until it next runs cleanly; the notifier asks here so it does not push the job as well.
  const stepJobs = new Set();
  const claimStep = (jobId) => {
    stepJobs.add(jobId);
    if (stepJobs.size > 500) stepJobs.delete(stepJobs.values().next().value);
  };
  const owns = (jobId) => stepJobs.has(jobId);
  const alertKey = (flow) => `flow.failed:${flow.id}`;
  /**
   * Through the health-alert ledger: sent once, or kept as not announced when nothing can be sent.
   * `actorId` is who ran the run the words describe; its step errors are that account's and the
   * owner's to read (sweep 3), whoever runs the flow next. Null when nobody can be named.
   */
  function announce(flow, headline, message, actorId) {
    if (!alerts) return;
    try { Promise.resolve(alerts.raise({ key: alertKey(flow), title: `${headline}: ${flow.name}`, message: String(message).slice(0, 500), priority: "high", actorId: typeof actorId === "string" ? actorId : null })).catch(() => {}); } catch { /* the flow's own record stands */ }
  }
  /** Who ran a run, from its jobs: each of one run's jobs is its runner's. Null when they do not say. */
  function runnerOf(jobIds) {
    const runners = new Set((jobIds ?? []).filter(Boolean).map((jobId) => store.getJob?.(jobId)?.createdBy ?? null));
    const [only] = runners;
    return runners.size === 1 && typeof only === "string" ? only : null;
  }
  function settle(flow, options) {
    if (!alerts) return;
    try { Promise.resolve(alerts.clear(alertKey(flow), options)).catch(() => {}); } catch { /* nothing to clear */ }
  }

  function assertMayManage(flow, actorId, role) {
    if (!flow) throw new Error("Flow not found");
    if (flow.createdBy !== actorId && role !== "owner") throw new Error("Only the flow's creator or an owner can change it");
  }

  /** A cadence is optional; present, it must be a schedule the scheduler itself would accept. */
  function cadenceFields(cadence) {
    if (!cadence || !cadence.frequency) return { frequency: null, minute: null, hour: null, weekday: null, nextDueAt: null };
    const problem = validateCadence(cadence);
    if (problem) throw new Error(problem);
    return {
      frequency: cadence.frequency, minute: cadence.minute, hour: cadence.hour ?? null, weekday: cadence.weekday ?? null,
      nextDueAt: computeNextRun(cadence, now()).toISOString(),
    };
  }

  /** Only what a step means persists: its operation, its parameters, and (if given) its name. */
  // Keeps exactly the fields validateFlow understands, so junk keys never persist. Every new
  // step field must be carried here or it silently vanishes at save time; the schema normalizer
  // dropping containerFollowsHost shipped a broken release the same way.
  function normalizeSteps(steps) {
    return steps.map((step) => ({
      operationId: step.operationId, parameters: step.parameters ?? {},
      ...(typeof step.name === "string" ? { name: step.name } : {}),
      ...(step.onFailure !== undefined ? { onFailure: step.onFailure } : {}),
      ...(step.retry !== undefined ? { retry: step.retry } : {}),
      ...(step.when !== undefined ? { when: { value: step.when.value, ...(step.when.equals !== undefined ? { equals: step.when.equals } : {}) } } : {}),
    }));
  }

  /** An operation only the owner may run (minimumRole "owner"). */
  const ownerOnly = (step) => registry.get?.(step?.operationId)?.minimumRole === "owner";
  /** JSON with object keys in one order, so two steps compare by what they hold. */
  const canonical = (value) => JSON.stringify(value ?? null, (_key, entry) => (entry && typeof entry === "object" && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) : entry));
  const sameStep = (left, right) => Boolean(left && right) && canonical(normalizeSteps([left])[0]) === canonical(normalizeSteps([right])[0]);

  /**
   * The steps to store, as saved by someone with `role` (sweep 2). A flow runs as whoever starts it,
   * so a step only the owner may run is the owner's to put in one: an operator's flow holding an HTTP
   * request to their own address ran with the owner's authority when the owner clicked Run now.
   * Saved by the owner, a new or changed such step is marked ownerAdded; one already stored unchanged
   * keeps the mark it had, whoever saves it, so sending the steps back keeps nothing the owner has
   * not kept (keepStep below). For the owner's save that is wherever it was stored (sweep 5): it was
   * matched by place, so removing or adding a step before an unkept one moved it somewhere nothing
   * was stored, and it was marked as the owner's own. Of two the same, the unkept one is matched
   * first, so a match that cannot tell them apart never keeps a step. Saved by anyone else, it must
   * be one already stored at the same place, unchanged (the owner's step in an operator's flow, put
   * back by the routes as stored). Anything else is refused.
   */
  function authorSteps(steps, role, stored = []) {
    const submitted = normalizeSteps(steps);
    const matched = new Map(); // submitted place -> stored place
    const taken = new Set();
    submitted.forEach((step, index) => {
      if (ownerOnly(step) && sameStep(stored[index], step)) { matched.set(index, index); taken.add(index); }
    });
    if (role === "owner") {
      submitted.forEach((step, index) => {
        if (!ownerOnly(step) || matched.has(index)) return;
        const same = stored.flatMap((entry, position) => (!taken.has(position) && sameStep(entry, step) ? [position] : []));
        const position = same.find((candidate) => stored[candidate].ownerAdded !== true) ?? same[0];
        if (position !== undefined) { matched.set(index, position); taken.add(position); }
      });
    }
    const authored = submitted.map((step, index) => {
      if (!ownerOnly(step)) return step;
      if (matched.has(index)) return { ...step, ...(stored[matched.get(index)].ownerAdded === true ? { ownerAdded: true } : {}) };
      if (role === "owner") return { ...step, ownerAdded: true };
      throw Object.assign(new Error(`Only the owner can put step ${index + 1} (${registry.get(step.operationId).title}) in a flow: only the owner may run it, and a flow runs as whoever starts it`), { code: "flow_step_owner_only" });
    });
    if (role !== "owner") keepStepsOwnerStepsRead(authored, stored);
    return authored;
  }

  const titleOf = (step) => registry.get?.(step?.operationId)?.title ?? step?.operationId;
  /** The step names a step reads: its parameters' placeholders and its condition's. */
  const namesRead = (step) => [...referencesIn(step?.parameters ?? {}), ...(step?.when ? referencesIn({ value: step.when.value }) : [])].map((reference) => reference.step);

  /**
   * A step only the owner may run reads earlier steps' results through {{ steps.x.y }} and `when`
   * (sweep 3). Whoever can change one of those steps chooses what the owner's step sends, and where,
   * and whether it runs at all, the next time the owner presses Run now: keeping the owner's step
   * unchanged was not enough. So a save by anyone but the owner leaves every step an owner-only step
   * reads, directly or through the steps it reads in turn, where it is and as it is. An owner-only
   * step moved or removed is refused already (authorSteps above, and the routes' hidden-step guard).
   */
  function keepStepsOwnerStepsRead(submitted, stored) {
    for (const [index, ownersStep] of stored.entries()) {
      if (!ownerOnly(ownersStep) || !sameStep(ownersStep, submitted[index])) continue;
      const read = new Set();
      const pending = namesRead(ownersStep);
      while (pending.length) {
        const name = pending.pop();
        if (read.has(name)) continue;
        read.add(name);
        const source = stored.find((step, position) => position < index && step.name === name);
        if (source) pending.push(...namesRead(source));
      }
      for (const [position, step] of stored.entries()) {
        if (position >= index || typeof step.name !== "string" || !read.has(step.name) || sameStep(step, submitted[position])) continue;
        throw Object.assign(new Error(`Only the owner can change, move or remove step ${position + 1} (${titleOf(step)}): step ${index + 1} (${titleOf(ownersStep)}), which only the owner may run, reads its result. Leave it where it is, as it is, to save your other changes.`), { code: "flow_step_owner_only" });
      }
    }
  }

  /**
   * A step only the owner may run, in a flow someone else created, that the owner has not kept since
   * it was put there: saved before steps were checked (above), or carried over from then. Not run
   * until the owner keeps it: "Keep this step" on the Automations page keeps that one step, and only
   * it (keepStep in update). Each as `{ step, title, reads }` (step counted from 1; `reads`, the
   * names of the steps whose results it uses), in order; none, an empty list.
   */
  function stepsToKeep(flow) {
    if ((store.findOwnerById?.(flow.createdBy)?.role ?? null) === "owner") return [];
    return (flow.steps ?? []).flatMap((step, index) => (ownerOnly(step) && step.ownerAdded !== true
      ? [{ step: index + 1, title: registry.get(step.operationId).title, reads: [...new Set(namesRead(step))] }]
      : []));
  }
  function unvouchedStep(flow) {
    const [unkept] = stepsToKeep(flow);
    if (!unkept) return null;
    return `step ${unkept.step} (${unkept.title}) is one only the owner may run, and the owner has not kept it since someone else put it there. The owner can keep it with "Keep this step" on this automation in Automations`;
  }

  /**
   * A flow may run after another completes (ADR-002 addendum, v1.45.0). The link must point at a
   * real flow, never itself, and never close a loop: A after B after A would run forever on the
   * strength of one click.
   */
  function checkTrigger(triggerFlowId, ownId = null) {
    if (triggerFlowId === null || triggerFlowId === undefined) return null;
    let current = triggerFlowId;
    for (let depth = 0; depth < chainLimit; depth += 1) {
      if (current === ownId) return "that would make the flow trigger itself in a loop";
      const flow = store.getFlow(current);
      // Only the flow pointed at directly must exist; a gap further up the chain (a flow
      // deleted before follower cleanup existed) ends the walk rather than blaming this link.
      if (!flow) return depth === 0 ? "the flow it should run after does not exist" : null;
      if (!flow.triggerFlowId) return null;
      current = flow.triggerFlowId;
    }
    return `flows may chain at most ${chainLimit} deep`;
  }

  /**
   * A flow may be armed for one managed drive (M26.5, ADR-002 addendum): BoxPilot's own finding
   * that /mnt/<name> went dead or read-only starts it. A drive has at most one, or two would race
   * each other remounting the same folder. Shares and the swap file have their own operations.
   */
  function checkDriveTrigger(triggerDrive, ownId = null) {
    if (triggerDrive === null || triggerDrive === undefined) return null;
    if (typeof triggerDrive !== "string" || !mountNamePattern.test(triggerDrive) || triggerDrive.startsWith("share-") || triggerDrive === "swap") return "the drive must be one BoxPilot mounts under /mnt";
    const other = store.listFlows().find((flow) => flow.triggerDrive === triggerDrive && flow.id !== ownId);
    if (other) return `${other.name} already runs when ${mountpointFor(triggerDrive)} drops`;
    return null;
  }

  // The stored hash is never the browser's business; strip it from anything a route returns.
  const withoutHash = ({ webhookHash: _webhookHash, ...flow }) => flow;

  /**
   * A flow's steps, refused if one carries a secret or is high risk for what it acts on; `prefix`
   * says why for a flow already saved. validateFlow refuses an operation that is high risk itself;
   * one the job layer raises to high for its subject (installing an app whose manifest says so)
   * needs the job layer's answer, and would otherwise stop the flow at that step on every run.
   */
  /** A health condition a flow may be armed for (M64), or why not. Null clears it. */
  function checkAlertTrigger(triggerAlert) {
    if (triggerAlert === null || triggerAlert === undefined) return null;
    if (typeof triggerAlert !== "string" || !Object.hasOwn(alertTriggers, triggerAlert)) return "choose a condition from the list of ones an automation can react to";
    return null;
  }

  async function refuseStoredSteps(steps, prefix = "") {
    const problem = await flowSecretProblem(steps, { registry, secretEnvNamesFor });
    if (problem) throw new Error(`${prefix}${problem}`);
    if (typeof jobs?.effectiveRisk !== "function") return;
    for (const [index, step] of steps.entries()) {
      const operation = registry.get?.(step?.operationId);
      if (operation && await jobs.effectiveRisk(step.operationId, step.parameters ?? {}) === "high") throw new Error(`${prefix}step ${index + 1}: ${operation.title} is high risk here and cannot be part of a flow (ADR-002)`);
    }
  }

  async function create({ name, steps, createdBy, role = "owner", cadence = null, triggerFlowId = null, triggerDrive = null, triggerAlert = null }) {
    const problem = validateFlow({ name, steps }, registry);
    if (problem) throw new Error(problem);
    const authored = authorSteps(steps, role);
    await refuseStoredSteps(steps);
    const triggerProblem = checkTrigger(triggerFlowId) ?? checkDriveTrigger(triggerDrive) ?? checkAlertTrigger(triggerAlert);
    if (triggerProblem) throw new Error(triggerProblem);
    if (triggerDrive && triggerAlert) throw new Error("a flow that reconnects a drive runs only when that drive drops");
    return withoutHash(store.createFlow({ name: name.trim(), steps: authored, createdBy, triggerFlowId, ...(triggerDrive ? { triggerDrive } : {}), ...(triggerAlert ? { triggerAlert } : {}), ...cadenceFields(cadence) }));
  }

  /**
   * Flows as the page sees them. The hash never travels to a browser: it is not invertible, but it
   * is also not the page's business. Nor does a secret: a flow saved before its secret was refused
   * still holds it, and GET /flows answers every signed-in role, so each step goes out masked.
   */
  async function list() {
    const masked = async (step) => {
      const operation = registry.get?.(step?.operationId);
      if (!operation || !step.parameters || typeof step.parameters !== "object") return step;
      return { ...step, parameters: maskSecrets(step.parameters, await secretPaths(operation, step.parameters, { secretEnvNamesFor })) };
    };
    return Promise.all(store.listFlows().map(async (flow) => ({ ...withoutHash(flow), steps: await Promise.all((flow.steps ?? []).map(masked)), risk: flowRisk(flow.steps, registry), running: running.has(flow.id), ownerToKeep: stepsToKeep(flow) })));
  }

  async function update(id, { name, steps, cadence, enabled, triggerFlowId, triggerAlert, keepStep }, actorId, { role = "owner" } = {}) {
    const flow = store.getFlow(id);
    assertMayManage(flow, actorId, role);
    if (keepStep !== undefined) return keepOwnersStep(flow, keepStep, { actorId, role, alone: [name, steps, cadence, enabled, triggerFlowId, triggerAlert].every((value) => value === undefined) });
    // A drive-armed flow runs unattended the moment its drive drops, so what it runs was fixed when the
    // drive was armed (M26.5): it can be renamed, paused or resumed, and anything else means disarming
    // and arming again. The same steps sent back by an edit form are not a change.
    if (flow.triggerDrive) {
      const stepsChanged = steps !== undefined && JSON.stringify(normalizeSteps(steps)) !== JSON.stringify(normalizeSteps(flow.steps));
      if (stepsChanged || cadence !== undefined || triggerFlowId !== undefined || triggerAlert !== undefined) throw new Error(`${flow.name} reconnects ${mountpointFor(flow.triggerDrive)} when it drops; to change what it does, stop reconnecting automatically and arm the drive again`);
    }
    const problem = validateFlow({ name: name ?? flow.name, steps: steps ?? flow.steps }, registry);
    if (problem) throw new Error(problem);
    // Only new or changed owner-only steps are the editor's; those already there stay as they were.
    const authored = steps ? authorSteps(steps, role, flow.steps) : undefined;
    // The steps as they will be after this edit, new or kept: editing was once the way round the check.
    await refuseStoredSteps(steps ?? flow.steps);
    if (triggerFlowId !== undefined) {
      const triggerProblem = checkTrigger(triggerFlowId, id);
      if (triggerProblem) throw new Error(triggerProblem);
    }
    const alertProblem = checkAlertTrigger(triggerAlert);
    if (alertProblem) throw new Error(alertProblem);
    const changes = { name: name?.trim(), steps: authored, enabled, triggerFlowId, triggerAlert };
    if (cadence !== undefined) Object.assign(changes, cadenceFields(cadence));
    // Re-enabling a scheduled flow computes the next due time afresh, so a flow paused for a
    // month does not fire the moment it is switched back on to make up for missed Sundays.
    if (enabled === true && flow.frequency && cadence === undefined) {
      changes.nextDueAt = computeNextRun(flow, now()).toISOString();
    }
    return withoutHash(store.updateFlow(id, changes, { actorId }));
  }

  /**
   * "Keep this step" (sweep 4): the owner keeps the one owner-only step the notice showed them,
   * counted from 1, as it is stored; every other step keeps the mark it had. On its own: a request
   * that changes anything else is refused, so nothing rides along with the keep.
   */
  function keepOwnersStep(flow, keepStep, { actorId, role, alone }) {
    if (role !== "owner") throw Object.assign(new Error("Only the owner can keep a step only the owner may run"), { code: "flow_step_owner_only" });
    if (!alone) throw new Error("A step is kept on its own, with nothing else about the flow changed");
    if (!stepsToKeep(flow).some((entry) => entry.step === keepStep)) throw new Error(`Step ${keepStep} has nothing to keep: it is not a step only the owner may run that waits for the owner`);
    const steps = flow.steps.map((step, index) => (index === keepStep - 1 ? { ...step, ownerAdded: true } : step));
    return withoutHash(store.updateFlow(flow.id, { steps }, { actorId }));
  }

  function remove(id, actorId, { role = "owner" } = {}) {
    const flow = store.getFlow(id);
    assertMayManage(flow, actorId, role);
    store.deleteFlow(id, { actorId });
    settle(flow, { quietly: true }); // deleted, not fixed: nothing to announce
  }

  /**
   * Wait for one step's job to reach a terminal state, bounded by the operation's own budget. The
   * budget starts when the job does, not when it was approved: a drive's reconnect queued behind a
   * six-hour sync was declared lost while it waited, and ran later with nobody watching. While the
   * job says it is waiting in the helper's queue it is not lost - the job layer gives up on it at
   * the queue ceiling and settles it - so the wait is bounded by that ceiling plus the budget.
   */
  async function awaitJob(jobId, timeoutMs) {
    const ceiling = Date.now() + queuedCeilingMs + timeoutMs;
    let deadline = Date.now() + timeoutMs;
    for (;;) {
      const job = store.getJob(jobId);
      if (!job) throw new Error("The step's job record disappeared");
      if (["completed", "failed", "cancelled"].includes(job.state)) return job;
      if (waitingInQueue(job)) deadline = Math.min(Date.now() + timeoutMs, ceiling);
      // The deadline above is wall-clock seconds of a running step, so the comparison must be too:
      // a fixed clock would make it expire instantly or never.
      // eslint-disable-next-line boxpilot/use-the-injected-clock
      if (Date.now() > deadline) throw new Error("The step did not finish inside its operation's own time budget");
      await nextChangeOf(jobId);
    }
  }

  /**
   * The job's next change as the store tells of it, or the poll interval, whichever comes first
   * (M50): a step waiting on a six-hour job read its record every second of those hours. The poll
   * stays as the fallback for a store that does not tell, and for the queue ceiling's own clock.
   */
  function nextChangeOf(jobId) {
    return /** @type {Promise<void>} */ (new Promise((resolve) => {
      let unsubscribe = () => {};
      const timer = setTimeout(() => { unsubscribe(); resolve(); }, pollMs);
      if (typeof store.subscribeJobs === "function") {
        unsubscribe = store.subscribeJobs((job) => { if (job?.id === jobId) { clearTimeout(timer); unsubscribe(); resolve(); } });
      }
    }));
  }

  /**
   * Run a flow now, under the authority of the person who asked. Sequential on purpose: a stopped
   * chain is diagnosable, and step three may depend on step two having actually happened.
   */
  /** Everything that can refuse a run, checked before anything starts. Shared by run() and launch(). */
  function preflight(id, role) {
    const flow = store.getFlow(id);
    if (!flow) throw new Error("Flow not found");
    if (["viewer", "disabled"].includes(role)) throw new Error("Viewers cannot run flows");
    if (running.has(id)) throw new Error(`${flow.name} is already running`);
    const problem = validateFlow(flow, registry) ?? unvouchedStep(flow);
    if (problem) throw new Error(`This flow is no longer valid: ${problem}`);
    if (approvalModeOf(store) === "always-password") {
      throw new Error("Approval mode is set to always ask, so flows cannot run: each step would need its own password. Change the approval mode to run flows.");
    }
    return flow;
  }

  /**
   * Refuse or begin, and return at once. The HTTP route used to await run() itself, holding the
   * response open for the whole flow: fine on a direct connection, but a proxy that gives up on a
   * long request - long before apt does - made the page show "the run was refused" while the flow
   * was still running. The page has treated the flow list as the truth since then; this makes the
   * route honest about it. Every refusal still comes back from here, before the run starts, with
   * the same message. The run itself records its own outcome on the flow; only a failure before it
   * can do that is reported, so nothing is lost by not being awaited.
   */
  async function launch(id, actorId, { role = "owner" } = {}) {
    await refuseStoredSteps(preflight(id, role).steps, "This flow is no longer valid: ");
    // Checked again after waiting on the catalog, and with nothing between this and run() taking
    // the flow: a second start in that gap must be refused to its own caller, not merely logged.
    const flow = preflight(id, role);
    run(id, actorId, { role }).catch((error) => {
      if (!recordedRunFailure.test(error.message)) report(`[boxpilot] flow ${flow.name} could not be run: ${error.message}`);
    });
    return { started: true, id, name: flow.name };
  }

  /**
   * `resume` (recover() only) goes on with a run a BoxPilot restart stopped before step `from` began:
   * the steps before it keep their jobs, results, skips and problems, and the run says it resumed.
   */
  async function run(id, actorId, { role = "owner", chainDepth = 0, silent = false, resume = null } = {}) {
    const flow = preflight(id, role);
    // A drive's trigger words its own outcome (runForDrive); every other run is told from here, as this run's.
    const tell = silent ? () => {} : (target, headline, message) => announce(target, headline, message, actorId);

    running.add(id);
    let completedRun = false;
    const from = resume?.from ?? 0;
    // One entry per step, in step order: a job id, or null for a step whose condition was not
    // met. The page maps run entries back to steps by position, so skipped steps hold their place.
    const jobIds = resume ? [...resume.jobIds] : [];
    const problems = resume ? [...resume.problems] : [];
    const notes = resume ? [`resumed at step ${from + 1} after BoxPilot restarted`] : [];
    let skippedByCondition = resume?.skipped ?? 0;
    const namedResults = resume ? { ...resume.namedResults } : {};
    // A resumed run says so while it runs, so a second restart does not resume it again.
    const resumedWords = resume ? `, ${resumedMark}` : "";
    try {
      // A flow saved before its secret (or its step's raised tier) was refused still carries it: it
      // does not run, like any other flow validateFlow no longer accepts. Checked after the flow is marked running, so the
      // wait on the catalog cannot let a second start slip past preflight.
      await refuseStoredSteps(flow.steps, "This flow is no longer valid: ");
      for (const [index, step] of flow.steps.entries()) {
        if (index < from) continue;
        const operation = registry.get(step.operationId);
        const title = operation?.title ?? step.operationId;
        // A condition reads an earlier step's recorded result; false means the step is skipped
        // and holds its place, not failed. A reference that cannot resolve is a real failure:
        // hiding a typo behind "condition not met" would make every misspelling silent.
        if (step.when) {
          // A named step that never finished (skipped by its own condition, or failed under a
          // keep-going policy) is not a typo: the condition cannot be true, so this step
          // skips too. Only a missing FIELD on a step that did finish fails loudly.
          const reads = referencesIn({ value: step.when.value });
          if (reads.length === 1 && !Object.hasOwn(namedResults, reads[0].step)) { jobIds.push(null); skippedByCondition += 1; continue; }
          let read;
          try {
            read = resolveValues({ value: step.when.value }, namedResults).value;
          } catch (error) {
            const summary = `failed at step ${index + 1} (${title}): its condition ${error.message}`.slice(0, 300);
            store.markFlowRun(id, { result: summary, jobIds });
            store.recordAudit("flow.failed", { actorId, subjectId: id, details: { step: index + 1, operationId: step.operationId, reason: error.message.slice(0, 200) } });
            tell(flow, "Automation stopped", `${flow.name} ${summary}`);
            throw new Error(`${flow.name} ${summary}`);
          }
          const met = step.when.equals !== undefined ? read === step.when.equals : Boolean(read);
          if (!met) { jobIds.push(null); skippedByCondition += 1; continue; }
        }
        // A step may carry up to three extra attempts for transient failures (an apt lock, a
        // busy mirror). Each attempt is its own recorded job; the run's slot keeps the attempt
        // that counted. Only a job that ran and failed is retried: staging refusals are
        // deterministic, a cancellation was somebody's decision, and a lost-sight step may
        // still be running.
        const attemptsAllowed = 1 + (step.retry ?? 0);
        let finished = null;
        for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
          let job = null;
          try {
            // References to earlier steps become the values those steps recorded, here at the last
            // moment before staging, so the job is created and validated with real parameters.
            const parameters = resolveValues(step.parameters ?? {}, namedResults);
            job = await jobs.createOperationJob(step.operationId, parameters, actorId, { role });
            claimStep(job.id);
            if (attempt === 1) jobIds.push(job.id); else jobIds[index] = job.id;
            // Progress lands as it happens, not at the end: the page can show which step is running
            // and its live output, and a crash mid-run leaves an honest record of where it stopped.
            store.markFlowRun(id, { result: `running step ${index + 1} of ${flow.steps.length} (${title})${attempt > 1 ? `, attempt ${attempt} of ${attemptsAllowed}` : ""}${resumedWords}`, jobIds });
            await jobs.approveAndStart(job.id, actorId, {});
          } catch (error) {
            if (job && typeof jobs.cancelJob === "function") {
              try { jobs.cancelJob(job.id, actorId, { role, reason: `Flow step could not start: ${error.message}`.slice(0, 200) }); } catch { /* already terminal */ }
            }
            if (job === null && attempt === 1) jobIds.push(null);
            store.recordAudit("flow.failed", { actorId, subjectId: id, details: { step: index + 1, operationId: step.operationId, reason: error.message.slice(0, 200) } });
            if (step.onFailure === "continue") { problems.push(`step ${index + 1} (${title}) could not start: ${error.message}`.slice(0, 200)); break; }
            const summary = `failed at step ${index + 1} (${title}): ${error.message}`.slice(0, 300);
            store.markFlowRun(id, { result: summary, jobIds });
            // No job ran, so no failed-job push carries the news; this is the flow's own to send.
            tell(flow, "Automation stopped", `${flow.name} ${summary}`);
            throw new Error(`${flow.name} ${summary}`);
          }
          try {
            finished = await awaitJob(job.id, maxStepMs ?? ((operation?.timeoutMs ?? 180_000) + 60_000));
          } catch (error) {
            // Losing sight of a step is not the same as the step failing: the job may well still be
            // running, so the next step must not start whatever this step's failure policy says.
            const summary = `lost sight of step ${index + 1} (${title}): ${error.message}`.slice(0, 300);
            store.markFlowRun(id, { result: summary, jobIds });
            store.recordAudit("flow.failed", { actorId, subjectId: id, details: { step: index + 1, operationId: step.operationId, jobId: job.id, reason: error.message.slice(0, 200) } });
            tell(flow, "Automation stopped", `${flow.name} ${summary}`);
            throw new Error(`${flow.name} ${summary}`);
          }
          if (finished.state === "completed") {
            if (attempt > 1) notes.push(`step ${index + 1} (${title}) succeeded on attempt ${attempt} of ${attemptsAllowed}`);
            break;
          }
          // A job that used its whole budget after it started was given up on, not stopped: its own
          // record says it may still be running. That is losing sight of the step by another name,
          // so neither a retry (a second copy beside the first) nor a keep-going policy applies.
          // A root task past its own limit is the same: the runner writes it down and lets it run on.
          if (finished.state === "failed" && mayStillBeRunning(finished.timeout)) {
            const summary = `lost sight of step ${index + 1} (${title}): it did not finish inside its time budget and may still be running on the server, so later steps did not start`.slice(0, 300);
            store.markFlowRun(id, { result: summary, jobIds });
            store.recordAudit("flow.failed", { actorId, subjectId: id, details: { step: index + 1, operationId: step.operationId, jobId: job.id, attempt, reason: "ran out of its whole time budget" } });
            tell(flow, "Automation stopped", `${flow.name} ${summary}`);
            throw new Error(`${flow.name} ${summary}`);
          }
          store.recordAudit("flow.failed", { actorId, subjectId: id, details: { step: index + 1, operationId: step.operationId, jobId: job.id, attempt } });
          if (finished.state === "failed" && attempt < attemptsAllowed) {
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            continue;
          }
          if (step.onFailure === "continue") { problems.push(`step ${index + 1} (${title}) ${finished.state === "failed" ? "failed" : finished.state}${attemptsAllowed > 1 ? ` after ${attempt} attempts` : ""}`.slice(0, 200)); break; }
          const summary = `stopped at step ${index + 1} (${title})${attemptsAllowed > 1 ? ` after ${attempt} attempts` : ""}: ${finished.error ?? finished.state}`.slice(0, 300);
          store.markFlowRun(id, { result: summary, jobIds });
          // The step's job belongs to the flow (see claimStep), so its failure is told here, once per flow.
          tell(flow, "Automation stopped", `${asSentence(`${flow.name} ${summary}`)} Earlier steps ran and stand; each one's job record says what it did.`);
          throw new Error(`${flow.name} ${summary}. Earlier steps ran and stand; each one's job record says what it did.`);
        }
        if (finished?.state !== "completed") continue;
        if (typeof step.name === "string") namedResults[step.name] = finished.result ?? {};
      }
      // A retry that saved a step and a condition that skipped one are footnotes on success,
      // never problems: the red style is for runs that actually went wrong.
      const asides = [...notes, ...(skippedByCondition > 0 ? [`${skippedByCondition} step${skippedByCondition === 1 ? "" : "s"} skipped by condition`] : [])];
      const result = problems.length
        ? `completed with problems: ${problems.join("; ")}`.slice(0, 300)
        : asides.length ? `completed (${asides.join("; ")})`.slice(0, 300) : "completed";
      store.markFlowRun(id, { result, jobIds });
      // A step that failed under a keep-going policy is still a failure; its job no longer pushes on its own.
      if (problems.length) tell(flow, "Automation finished with problems", `${flow.name} ${result}`);
      else settle(flow);
      store.recordAudit("flow.completed", { actorId, subjectId: id, details: { steps: flow.steps.length, problems: problems.length, ...(resume ? { resumedAt: from + 1 } : {}) } });
      completedRun = true;
      return { completed: true, steps: flow.steps.length, jobIds, problems };
    } finally {
      running.delete(id);
      // Followers start only after this flow has let go of itself: its record is final, and
      // it no longer reads as running while the chain behind it works through its own steps.
      if (completedRun) await runFollowers(id, { depth: chainDepth });
    }
  }

  /**
   * The webhook (ADR-002 addendum, v1.50.0): a token minted by the flow's creator, delegated
   * authority for exactly one action. Only the hash is stored, the caller chooses only WHEN
   * (nothing from the request reaches any step), and firing goes through the same door as a
   * scheduled run, refusals and all.
   */
  function mintWebhook(id, actorId, { role = "owner" } = {}) {
    const flow = store.getFlow(id);
    assertMayManage(flow, actorId, role);
    // A drive-armed flow remounts its drive and restarts the apps on it; its one trigger is the
    // drive dropping (M26.5). A webhook would let whoever holds the URL do that to a healthy drive.
    if (flow.triggerDrive) throw new Error(`${flow.name} runs only when ${mountpointFor(flow.triggerDrive)} drops, so it cannot be given a webhook`);
    const token = randomBytes(32).toString("base64url");
    store.setFlowWebhook(id, createHash("sha256").update(token).digest("hex"), { actorId });
    return { token };
  }

  function clearWebhook(id, actorId, { role = "owner" } = {}) {
    const flow = store.getFlow(id);
    assertMayManage(flow, actorId, role);
    store.setFlowWebhook(id, null, { actorId });
    return { removed: true };
  }

  // A caller may fire one flow at most this often; beyond it the answer is 429 without a run.
  const webhookFires = new Map();
  const webhookLimit = { count: 6, perMs: 60_000 };

  /**
   * Fire a flow from its webhook. Returns "accepted" | "not-found" | "rate-limited"; the run
   * itself happens after the response, under the creator's stored authority, and a refusal is
   * recorded on the flow and notified exactly like a scheduled run's.
   */
  function fireWebhook(id, token, { source = null } = {}) {
    const flow = store.getFlow(id);
    // A wrong token and a missing flow answer identically, so the URL cannot be probed apart.
    // A disabled flow answers as if it had no webhook: pausing is the revocation gesture the UI
    // offers, and it must revoke this trigger as it revokes the clock and flow-after-flow ones.
    if (!flow || !flow.webhookHash || flow.enabled === false || typeof token !== "string" || !token.length) return "not-found";
    const presented = createHash("sha256").update(token).digest();
    const stored = Buffer.from(flow.webhookHash, "hex");
    if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return "not-found";
    const recent = (webhookFires.get(id) ?? []).filter((at) => now().getTime() - at < webhookLimit.perMs);
    if (recent.length >= webhookLimit.count) { webhookFires.set(id, recent); return "rate-limited"; }
    webhookFires.set(id, [...recent, now().getTime()]);
    store.recordAudit("flow.webhook-fired", { actorId: flow.createdBy, subjectId: id, details: { source: source ? String(source).slice(0, 60) : null } });
    // Unhandled here would reject an un-awaited promise; a remote caller must never be able to
    // crash the web process, so the run is fired and its own failures are swallowed after being
    // recorded inside runUnderCreator.
    void runUnderCreator(flow, "was fired by its webhook but did not run").catch(() => {});
    return "accepted";
  }

  /** One flow run under its creator's stored authority, with refusals recorded and notified. `afterRun` follows a run that completed. */
  async function runUnderCreator(flow, refusalPhrase, { afterRun = null } = {}) {
    if (running.has(flow.id)) return;
    const creator = store.findOwnerById?.(flow.createdBy) ?? null;
    try {
      // No creator means no authority to borrow: refuse rather than run at owner privilege, or a
      // deleted operator's flow fired by webhook would escalate to owner.
      if (!creator) throw new Error("the flow's creator no longer exists");
      if (["viewer", "disabled"].includes(creator.role)) throw new Error(`${creator.username} can no longer approve jobs`);
      await run(flow.id, flow.createdBy, { role: creator.role });
      afterRun?.();
    } catch (error) {
      if (!recordedRunFailure.test(error.message)) {
        store.markFlowRun(flow.id, { result: `skipped: ${error.message}`.slice(0, 300), jobIds: [] });
        store.recordAudit("flow.skipped", { actorId: flow.createdBy, subjectId: flow.id, details: { reason: error.message.slice(0, 200) } });
        announce(flow, "Automation did not run", `${flow.name} ${refusalPhrase}: ${error.message}`.slice(0, 300), flow.createdBy);
      }
    }
  }

  /**
   * Note on a flow's record that its trigger fired and it did not run, and why. Written once per
   * reason: a drive waiting for a person is looked at every fifteen minutes, and the record and the
   * audit log should say so once rather than ninety-six times a day.
   */
  function recordSkip(id, reason) {
    const flow = store.getFlow(id);
    // Not over "running step N": that line is what recover() finds a run by after a restart.
    if (!flow || running.has(id)) return false;
    const result = `skipped: ${reason}`.slice(0, 300);
    if (flow.lastResult === result) return false;
    store.markFlowRun(id, { result, jobIds: [] });
    store.recordAudit("flow.skipped", { actorId: flow.createdBy, subjectId: id, details: { reason: String(reason).slice(0, 200) } });
    return true;
  }

  /**
   * Run a flow because the health condition it is armed for turned bad (M64; alert-triggers.mjs
   * decides when). The same door as a scheduled run: its creator's stored authority and refusals,
   * a refusal recorded on the flow and told to the owner. "started" or "busy" (it was running).
   * @param {string} id
   * @param {string} words what turned bad, as the flow's record says it
   */
  function fireForAlert(id, words) {
    const flow = store.getFlow(id);
    if (!flow || flow.enabled === false || !flow.triggerAlert) return "not-found";
    if (running.has(id)) return "busy";
    store.recordAudit("flow.alert-fired", { actorId: flow.createdBy, subjectId: id, details: { condition: flow.triggerAlert } });
    void runUnderCreator(flow, `was due to run because ${words} but did not run`).catch(() => {});
    return "started";
  }

  /**
   * A trigger fired and the flow did not run, for a reason that is not a refusal of the run itself
   * (a cooldown, a day's cap). Recorded once per reason; told to the owner once when it waits for
   * them or for tomorrow.
   * @param {string} id
   * @param {string} reason
   * @param {{ tell?: boolean }} [options]
   */
  function noteSkip(id, reason, { tell = false } = {}) {
    const recorded = recordSkip(id, reason);
    const flow = store.getFlow(id);
    if (recorded && tell && flow) announce(flow, "Automation held", `${flow.name} did not run: ${reason}.`, flow.createdBy);
    return recorded;
  }

  /**
   * What a run would do, without doing any of it (M64): each step's operation, the tier it would be
   * staged at, whether the person asking may stage it, what it reads from earlier steps and when it
   * is skipped, and everything that would refuse the run before it starts. Nothing is staged, no job
   * is created and the helper is not asked. A value read from an earlier step is not known until
   * that step has run, so its field is named as filled in then. A step only the owner may run says
   * only that to anyone else: its own problem could quote its settings, which they are not shown.
   * @param {{ id?: string, name?: unknown, steps?: unknown }} subject a saved flow's id, or unsaved steps
   * @param {{ role?: string }} [options]
   */
  async function dryRun(subject, { role = "owner" } = {}) {
    const saved = typeof subject?.id === "string" ? store.getFlow(subject.id) : null;
    if (typeof subject?.id === "string" && !saved) throw new Error("Flow not found");
    const name = saved?.name ?? (typeof subject?.name === "string" && subject.name.trim() ? subject.name.trim().slice(0, nameLimit) : "This automation");
    const steps = saved ? saved.steps : subject?.steps;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > stepLimit) return { name, wouldRun: false, refusals: [`steps must list 1 to ${stepLimit} operations`], steps: [] };
    const refusals = [];
    if (["viewer", "disabled"].includes(role)) refusals.push("Viewers cannot run flows");
    if (saved && running.has(saved.id)) refusals.push(`${saved.name} is already running`);
    const unkept = saved ? unvouchedStep(saved) : null;
    if (unkept) refusals.push(unkept);
    if (approvalModeOf(store) === "always-password") refusals.push("Approval mode is set to always ask, so flows cannot run: each step would need its own password");
    const secret = await flowSecretProblem(steps, { registry, secretEnvNamesFor });
    if (secret) refusals.push(secret);
    const named = new Set();
    const report = [];
    for (const [index, step] of steps.entries()) {
      const operation = typeof step?.operationId === "string" ? registry.get?.(step.operationId) ?? null : null;
      const parameters = step?.parameters && typeof step.parameters === "object" && !Array.isArray(step.parameters) ? step.parameters : {};
      const entry = {
        step: index + 1,
        operationId: operation ? step.operationId : null,
        title: operation?.title ?? "An operation this server does not have",
        risk: null,
        fillsIn: Object.keys(parameters).filter((key) => holdsPlaceholder(parameters[key])),
        reads: [...new Set(namesRead(step))],
        condition: step?.when && typeof step.when.value === "string" ? { value: step.when.value, ...(step.when.equals !== undefined ? { equals: step.when.equals } : {}) } : null,
        onFailure: step?.onFailure === "continue" ? "continue" : "stop",
        retry: Number.isInteger(step?.retry) ? step.retry : 0,
        problem: null,
      };
      const hidden = operation?.minimumRole === "owner" && role !== "owner";
      const problem = !operation ? "it is not a registered operation"
        : operation.internal ? internalRefusal(operation)
          : operation.risk === "high" ? "it is high risk, and a flow cannot hold a high-risk step"
            : typeof operation.confirm === "function" ? "it asks for a typed confirmation each time"
              : operation.readOnly ? "it only reads, and a flow's steps are changes"
                : hidden ? "only the owner may run it"
                  : entry.reads.find((read) => !named.has(read)) ? `it reads steps.${entry.reads.find((read) => !named.has(read))}, which is not an earlier step's name`
                    : stepParameterProblem(operation, step.operationId, parameters, registry);
      entry.problem = problem;
      if (!problem && entry.fillsIn.length === 0 && typeof jobs?.effectiveRisk === "function") {
        try { entry.risk = await jobs.effectiveRisk(step.operationId, parameters); } catch { entry.risk = null; }
        if (entry.risk === "high") entry.problem = "it is high risk with these settings, and a flow cannot hold a high-risk step";
      } else if (operation && !hidden) entry.risk = operation.risk;
      if (typeof step?.name === "string") named.add(step.name);
      report.push(entry);
    }
    return { name, wouldRun: refusals.length === 0 && report.every((entry) => !entry.problem), refusals, steps: report };
  }

  /**
   * Run a flow because the drive it is armed for went dead or read-only (M26.5). The same door as
   * every other trigger - its creator's stored authority, a scheduled run's refusals - and, like the
   * webhook, the trigger chooses only when: nothing about the drive reaches a step that the creator
   * did not write into it when arming. It announces nothing itself, because the caller has already
   * decided whether to fire at all (auto-reconnect.mjs) and words the outcome for the drive; it
   * returns what happened instead. The step jobs are the flow's, so no failed-job push goes either.
   */
  async function runForDrive(id) {
    const flow = store.getFlow(id);
    if (!flow) return { outcome: "refused", flow: null, jobs: [], error: "the automation no longer exists" };
    if (running.has(id)) return { outcome: "busy", flow, jobs: [], error: null };
    const creator = store.findOwnerById?.(flow.createdBy) ?? null;
    const jobsOf = (ids) => (ids ?? []).map((jobId) => (jobId ? store.getJob(jobId) : null));
    try {
      if (flow.enabled === false) throw new Error("it is paused");
      if (!creator) throw new Error("the flow's creator no longer exists");
      if (["viewer", "disabled"].includes(creator.role)) throw new Error(`${creator.username} can no longer approve jobs`);
      const result = await run(id, flow.createdBy, { role: creator.role, silent: true });
      return { outcome: result.problems.length ? "failed" : "completed", flow, jobs: jobsOf(result.jobIds), error: result.problems.join("; ") || null };
    } catch (error) {
      if (!recordedRunFailure.test(error.message)) {
        recordSkip(id, error.message);
        return { outcome: "refused", flow, jobs: [], error: error.message };
      }
      // The step's own error says what went wrong on the drive; the run's summary wraps it in the flow's name.
      const jobs = jobsOf(store.getFlow(id)?.lastJobIds);
      const stopped = jobs.filter(Boolean).find((job) => job.state !== "completed");
      const summary = error.message.startsWith(flow.name) ? error.message.slice(flow.name.length).trim() : error.message;
      return { outcome: "failed", flow, jobs, error: stopped?.error ?? summary };
    }
  }

  /**
   * Start the flows wired to run after this one completed, each under its own creator's stored
   * authority with the same refusals as a scheduled run. A follower failing is its own story,
   * recorded on the follower; it never rewrites the finished flow's result. Depth is bounded so
   * a chain someone managed to loop past validation cannot run forever.
   */
  async function runFollowers(flowId, { depth = 0 } = {}) {
    if (depth >= chainLimit) return;
    for (const follower of store.listFlowsTriggeredBy?.(flowId) ?? []) {
      await runUnderCreatorAtDepth(follower, depth + 1);
    }
  }

  /** runUnderCreator, threading the chain depth so follower cascades stay bounded. */
  async function runUnderCreatorAtDepth(flow, chainDepth) {
    if (running.has(flow.id)) return;
    const creator = store.findOwnerById?.(flow.createdBy) ?? null;
    try {
      if (!creator) throw new Error("the flow's creator no longer exists");
      if (["viewer", "disabled"].includes(creator.role)) throw new Error(`${creator.username} can no longer approve jobs`);
      await run(flow.id, flow.createdBy, { role: creator.role, chainDepth });
    } catch (error) {
      if (!recordedRunFailure.test(error.message)) {
        store.markFlowRun(flow.id, { result: `skipped: ${error.message}`.slice(0, 300), jobIds: [] });
        store.recordAudit("flow.skipped", { actorId: flow.createdBy, subjectId: flow.id, details: { reason: error.message.slice(0, 200) } });
        announce(flow, "Automation did not run", `${flow.name} was due to run after another flow but did not: ${error.message}`.slice(0, 300), flow.createdBy);
      }
    }
  }

  /**
   * Run flows whose clock has come due, each under its creator's stored authority. The clock is
   * the one trigger ADR-002 admits without a new consent story, because it is the contract the
   * scheduler already carries: the creator consented by writing the cadence, the consent is
   * visible on the page, and disabling the flow revokes it. Everything else about unattended
   * running is inherited too, including refusing to run under always-ask approval mode.
   *
   * Every due flow is started and left to run: the clocks are all advanced and the runs all fired
   * before any of them is waited on. tick() used to await each run in turn and turn away the ticks
   * that came meanwhile, so one slow flow - a step queued for hours behind other work - kept every
   * other schedule, and every follower, from starting. `running` still stops a flow lapping itself.
   * The promise returned settles once the runs this tick started have, for a caller that waits.
   */
  async function tick() {
    const due = store.listDueFlows(now().toISOString());
    const started = [];
    for (const flow of due) {
      // Advance the clock before running, so a slow flow cannot fire twice. Advanced BEFORE the
      // refusals in runUnderCreator, not after: when the creator had been demoted, the refusal threw
      // first and the clock never moved, so the flow was due again on the very next tick: a "did not
      // run" push to the owner's phone every sixty seconds, and 1,440 skipped rows a day into an audit
      // log capped at 20,000 - which evicts every other record in a fortnight.
      const nextDueAt = computeNextRun(flow, now()).toISOString();
      store.updateFlow(flow.id, { nextDueAt }, { actorId: flow.createdBy });
      if (running.has(flow.id)) continue;
      // A refusal before the run starts produces no job, so runUnderCreator records it and tells the
      // owner their schedule did not run; run() records its own failures.
      const recordRan = () => store.recordAudit("flow.scheduled-run", { actorId: flow.createdBy, subjectId: flow.id, details: { nextDueAt } });
      started.push(runUnderCreator(flow, "was due but did not run", { afterRun: recordRan })
        .catch((error) => report(`[boxpilot] scheduled flow ${flow.name} could not be run: ${error.message}`)));
    }
    await Promise.all(started);
    return due.length;
  }

  /**
   * Where a run a BoxPilot restart stopped can go on from (sweep 5), or why it cannot. It can when the
   * restart came between two steps: the step it was on had finished (completed), or had not begun -
   * its job still waiting for approval, or never started by the helper (state.recoverInterruptedJobs:
   * it was waiting behind other work, or for BoxPilot to come back from the restart). A step cut off
   * mid-run may have done anything, so that run stays interrupted, as before. Not resumed either: a
   * run already resumed once, one whose steps changed meanwhile, a drive's reconnect (auto-reconnect
   * holds the drive for a person), one whose runner can no longer run it, and one with a step still
   * to run that takes a person - high risk, a typed confirmation - or can restart BoxPilot again.
   * `{ from, actor, role, jobIds, namedResults, problems, skipped, staged, stopped, between }`, or
   * `{ why, between }`, `between` saying where it stopped (null when a step was cut off mid-run).
   */
  function resumePoint(flow, neverStarted) {
    const progress = /^running step (\d+) of (\d+)/.exec(flow.lastResult ?? "");
    if (!progress) return { why: null, between: null };
    const index = Number(progress[1]) - 1;
    const recorded = flow.lastJobIds ?? [];
    const jobId = recorded[index] ?? null;
    const job = jobId ? store.getJob?.(jobId) ?? null : null;
    // A step's job is recorded before the run says it is on that step; without it nothing is known.
    if (!job) return { why: null, between: null };
    const began = job.state !== "awaiting_approval" && !neverStarted.has(job.id);
    if (began && job.state !== "completed") return { why: null, between: null };
    const from = began ? index + 1 : index;
    // Where it stopped, as the record says it when it does not go on.
    const between = began ? `after step ${index + 1} (${job.title}) finished, so nothing after it ran` : `before step ${index + 1} (${job.title}) began, so nothing ran for step ${index + 1} or after it`;
    const refuse = (why) => ({ why, between });
    if (flow.lastResult.includes(resumedMark)) return refuse("it had already been resumed once after a restart");
    if (Number(progress[2]) !== (flow.steps ?? []).length) return refuse("its steps changed while it ran");
    if (flow.triggerDrive) return refuse("it reconnects a drive, which waits for a person after a restart");
    for (const [position, step] of flow.steps.entries()) {
      if (position < from) continue;
      const operation = registry.get?.(step.operationId);
      const title = titleOf(step);
      if (!operation) return refuse(`step ${position + 1} (${title}) is not a registered operation`);
      if (operation.risk === "high") return refuse(`step ${position + 1} (${title}) is high risk`);
      if (typeof operation.confirm === "function") return refuse(`step ${position + 1} (${title}) asks for a typed confirmation`);
      if (operation.restartsService || restartsBoxPilot(step.operationId, step.parameters ?? {})) return refuse(`step ${position + 1} (${title}) can restart BoxPilot`);
    }
    const actor = runnerOf(recorded.slice(0, index + 1));
    const role = actor ? store.findOwnerById?.(actor)?.role ?? null : null;
    if (!actor || !role || ["viewer", "disabled"].includes(role)) return refuse("who ran it cannot run it again");
    // What the steps before it left: their jobs, their named results, and what was skipped or failed.
    const jobIds = Array.from({ length: from }, (_, position) => recorded[position] ?? null);
    const namedResults = {};
    const problems = [];
    let skipped = 0;
    for (const [position, step] of flow.steps.slice(0, from).entries()) {
      const earlier = jobIds[position] ? store.getJob?.(jobIds[position]) ?? null : null;
      if (!earlier) { skipped += 1; continue; }
      if (earlier.state === "completed") { if (typeof step.name === "string") namedResults[step.name] = earlier.result ?? {}; continue; }
      problems.push(`step ${position + 1} (${titleOf(step)}) ${earlier.state}`.slice(0, 200));
    }
    return { from, actor, role, jobIds, namedResults, problems, skipped, between, staged: job.state === "awaiting_approval" ? job : null, stopped: began || job.state === "awaiting_approval" ? null : job };
  }

  /**
   * A run lives in this process, so a BoxPilot restart mid-run (a self-update, the upgrade's own
   * deferred service restart, a crash) leaves the record claiming "running step N" forever while
   * the flow looks idle. Startup rewrites those records to what is actually known. The step's own
   * job was already marked by the interrupted-jobs recovery, and may well have finished on its
   * own; the record says to check it rather than guessing.
   *
   * A run the restart stopped between two steps goes on instead, from the step that had not begun,
   * once (sweep 5): BoxPilot restarting itself after the night's update, the moment a backup step
   * finished, used to leave "back up, then copy off-box" without its copy, and the automations that
   * run after it never ran. Followers run after a resumed run completes, as after any. One that cannot
   * go on says nothing ran for the step that had not begun, and why. `interrupted` is what
   * state.recoverInterruptedJobs returned.
   */
  function recover(interrupted = []) {
    const neverStarted = new Set((interrupted ?? []).filter((entry) => entry?.neverStarted).map((entry) => entry.id));
    let recovered = 0;
    for (const flow of store.listFlows()) {
      if (!flow.lastResult || !flow.lastResult.startsWith("running step")) continue;
      recovered += 1;
      const point = resumePoint(flow, neverStarted);
      if (point.from !== undefined) {
        resumed.push(resumeRun(flow, point));
        continue;
      }
      const summary = (point.between === null
        ? `interrupted by a BoxPilot restart while ${flow.lastResult}; the step's job record says how far it got, and later steps did not run`
        : `interrupted by a BoxPilot restart ${point.between}. It was not run on from there: ${point.why}`).slice(0, 300);
      store.markFlowRun(flow.id, { result: summary, jobIds: flow.lastJobIds ?? [] });
      store.recordAudit("flow.interrupted", { actorId: flow.createdBy, subjectId: flow.id, details: { was: flow.lastResult.slice(0, 200), ...(point.why ? { notResumed: point.why } : {}) } });
      announce(flow, "Automation was interrupted", `${flow.name} was ${summary}`, runnerOf(flow.lastJobIds));
    }
    return recovered;
  }

  /** Runs recover() went on with, each settling once it has ended (for whoever waits on them). */
  const resumed = [];

  /** Go on with a run from the step a restart kept from beginning, under its runner's authority. */
  async function resumeRun(flow, point) {
    const reason = "BoxPilot restarted before this step began; its automation runs it again";
    // A step's job staged but never approved is withdrawn; one that never started says what happens next.
    if (point.staged) { try { jobs.cancelJob?.(point.staged.id, point.actor, { role: "owner", reason }); } catch { /* moved on already */ } }
    else if (point.stopped) { try { store.addJobStep(point.stopped.id, "rerun", "started", `${reason}.`); } catch { /* the run stands without it */ } }
    store.recordAudit("flow.resumed", { actorId: point.actor, subjectId: flow.id, details: { step: point.from + 1, was: flow.lastResult.slice(0, 200) } });
    try {
      return await run(flow.id, point.actor, { role: point.role, resume: point });
    } catch (error) {
      if (recordedRunFailure.test(error.message)) return null;
      // Refused before it began (no longer valid, approvals always ask): nothing ran from that step.
      const summary = `interrupted by a BoxPilot restart ${point.between}. It could not be run on from there: ${error.message}`.slice(0, 300);
      store.markFlowRun(flow.id, { result: summary, jobIds: point.jobIds });
      store.recordAudit("flow.interrupted", { actorId: point.actor, subjectId: flow.id, details: { notResumed: error.message.slice(0, 200) } });
      announce(flow, "Automation was interrupted", `${flow.name} was ${summary}`, point.actor);
      return null;
    }
  }

  function start(options = {}) {
    const { intervalMs = 60_000, interrupted = [] } = typeof options === "number" ? { intervalMs: options } : options;
    recover(interrupted);
    const timer = setInterval(() => { tick().catch(logged("flows")); }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Steps a flow can be built from without a parameter form: registered low and medium operations
   * every field of which is optional. The palette maintains itself as the registry grows.
   */
  /** Ready-made automations shipped as files; the shelf reads these rather than a hardcoded list. */
  function shelf() {
    return library.map((entry) => ({ slug: entry.slug, name: entry.name, description: entry.description, steps: entry.steps, ...(entry.reactsTo ? { reactsTo: entry.reactsTo } : {}) }));
  }

  function stepPalette() {
    const isScalar = (field) => ["string", "number", "boolean", undefined].includes(field.type);
    return registry.list()
      // validateFlow refuses these, so offering them would only lead to a refusal at save time.
      .filter((operation) => operation.risk !== "high" && !operation.readOnly && !operation.internal && typeof operation.confirm !== "function")
      // Buildable by a plain form, and never able to store a secret in the flow's JSON. A field
      // that is not a scalar (an array of packages, an object of app values) is fine only when it
      // is optional: the form omits it, which is valid. A required non-scalar field, or any secret
      // field, takes the whole operation out — the app-specific form is the place for those.
      .filter((operation) => Object.values(operation.parameters?.fields ?? {}).every((field) => !field.secret && (isScalar(field) || field.optional)))
      .map((operation) => ({
        operationId: operation.id, title: operation.title, risk: operation.risk, description: operation.description ?? "",
        // Only the scalar fields are offered; an optional non-scalar one is simply left unset.
        fields: Object.entries(operation.parameters?.fields ?? {}).filter(([, field]) => isScalar(field)).map(([name, field]) => ({
          name, type: field.type ?? "string", optional: Boolean(field.optional),
          enum: Array.isArray(field.enum) ? field.enum : null, default: field.default ?? null,
        })),
      }));
  }

  return { create, list, update, remove, run, launch, tick, start, recover, resumed: () => Promise.all(resumed), stepPalette, shelf, mintWebhook, clearWebhook, fireWebhook, owns, runForDrive, recordSkip, fireForAlert, noteSkip, dryRun };
}
