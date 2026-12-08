/**
 * Agents as the people who make them see them, in the web process: made, edited, rolled back and
 * deleted, with the grants each version holds; feedback on a run; export and import; and the
 * webhook another system (n8n, for one) starts an agent with. Part of the agents service
 * (service.mjs), which hands it what it uses.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { nextScheduledRun } from "./budget.mjs";
import { grantProblem, grantRaised, grantsOf } from "./grants.mjs";
import { nameKey, reservedNameProblem } from "./orchestrator.mjs";
import { exportDefinition, readDefinition } from "./portable.mjs";
import { SpecError, diffSpecs, normalizeSpec, specText } from "./spec.mjs";
import { digestToken, finishedStates } from "./store.mjs";
import { templateById, templateQuestions } from "./templates.mjs";
import { readParameters, renderSpec, shippedSpec } from "./template-sync.mjs";
import { AgentError, clip, refuse } from "./common.mjs";

const modelOrders = Object.freeze({ route: ["local", "auto", "claude"], dataPolicy: ["redacted", "as-is"] });

/**
 * The model fields (M72) that send more of an agent's data to Claude than BoxPilot gives an agent
 * unasked. The route counts from claude only: BoxPilot itself gives a new agent auto once Claude is
 * connected (M45.4), so an auto made by an operator while connected is not theirs to answer for.
 * An unknown value counts as raised, as in checkModel.
 * @param {any} model
 * @returns {string[]}
 */
function fieldsAboveDefault(model) {
  const above = (order, value, from) => {
    const at = order.indexOf(value ?? order[0]);
    return at < 0 || at > from;
  };
  const fields = [];
  if (above(modelOrders.route, model?.route, 1)) fields.push("route");
  if (above(modelOrders.dataPolicy, model?.dataPolicy, 0)) fields.push("dataPolicy");
  if (model?.claudeReadsDocuments === true) fields.push("claudeReadsDocuments");
  if (model?.claudeForViewers === true) fields.push("claudeForViewers");
  return fields;
}

/**
 * Agents still sending data to Claude on a non-owner's say (audit S17). Before 1.255.0 an operator
 * could raise their own agent's model, and checkModel lets a value left as it was stand, so those
 * raises outlived the fix. A field is listed when the version that first set its current value was
 * made by an account that is not the owner now; a version BoxPilot made (createdBy null) is not
 * anyone's raise. Pure: the caller hands in the agents and how to read a version and an account.
 * @param {{
 *   agents: Array<{ id: string, name?: string, version: number, spec: any }>,
 *   versionOf: (agentId: string, version: number) => { spec: any, createdBy: string | null } | null,
 *   accountOf: (id: string) => { username?: string, role?: string } | null,
 * }} input
 * @returns {Array<{ agentId: string, name: string, fields: string[], raisedBy: string }>}
 */
export function operatorRaisedAgents({ agents, versionOf, accountOf }) {
  const found = [];
  for (const agent of Array.isArray(agents) ? agents : []) {
    const fields = [];
    const by = new Set();
    for (const field of fieldsAboveDefault(agent?.spec?.model)) {
      const current = agent.spec.model[field];
      let setter = null;
      // The owner saving the agent since, with the value in front of them, has made it theirs: the
      // finding said "you can choose it again yourself", and that has to be enough to clear it.
      let ownerKept = false;
      // Two hundred versions back is far past any real history; the walk only has to end.
      for (let version = agent.version; version >= 1 && version > agent.version - 200; version -= 1) {
        const saved = versionOf(agent.id, version);
        if (!saved || saved.spec?.model?.[field] !== current) break;
        if (setter && setter.createdBy && accountOf(setter.createdBy)?.role === "owner") ownerKept = true;
        setter = saved;
      }
      if (!setter?.createdBy || ownerKept) continue;
      const account = accountOf(setter.createdBy);
      if (account?.role === "owner") continue;
      fields.push(field);
      by.add(account?.username ?? setter.createdBy);
    }
    if (fields.length) found.push({ agentId: agent.id, name: agent.spec?.name ?? agent.name ?? agent.id, fields, raisedBy: [...by].join(", ") });
  }
  return found;
}

/**
 * @param {{
 *   store: any, registry: any, cloud: any, limits: Record<string, number>, now: BoxPilot.Agents.Now,
 *   audit: BoxPilot.Agents.Audit, redact: BoxPilot.Agents.Redact,
 *   productVersion: string | null,
 *   personOf: BoxPilot.Agents.PersonOf,
 *   agentFor: (caller: any, id: string, options?: { edit?: boolean }) => any,
 *   canEdit: (caller: any, agent: any) => boolean,
 *   canSeeRun: (caller: any, run: any, agent?: any) => boolean,
 *   ownActor: (caller: any, id: string | null) => string | null,
 *   presentAgent: (caller: any, agent: any, options?: { detail?: boolean, module?: any }) => any,
 *   runEnded: (run: any, options?: { tree?: boolean }) => void,
 *   enqueueSystem: (agent: any, kind: string, trigger?: object) => any,
 *   sharingFor: (agent: any, spec?: any) => any, seedAgentExamples: (agent: any) => void,
 *   normalizeQuestions: (input: any, options?: { known?: any[] }) => any[], rememberExample: (run: any, signal: string) => any,
 *   accountOf?: (id: string) => { username?: string, role?: string } | null,
 * }} deps
 */
export function createAgentAdmin({ store, registry, cloud, limits, now, audit, redact, productVersion, personOf, agentFor, canEdit, canSeeRun, ownActor, presentAgent, runEnded, enqueueSystem, sharingFor, seedAgentExamples, normalizeQuestions, rememberExample, accountOf = () => null }) {
  /**
   * @param {any} caller
   * @param {{ template?: string | null, spec?: any, params?: any }} [body] `params`: the template's
   *   parameters (the app it watches, the drive it reads), filled into its words before it is saved.
   */
  function createAgent(caller, { template = null, spec = null, params = null } = {}) {
    const person = personOf(caller);
    if (!["owner", "operator"].includes(person.role)) refuse(403, "Only the owner and operators make agents", "forbidden");
    const base = template ? templateById(template) : null;
    if (template && !base) refuse(400, `There is no template called ${template}`, "invalid_agent");
    if (!base && params !== null && params !== undefined) refuse(400, "Parameters come with a template", "invalid_agent");
    if (store.listAgents().length >= 30) refuse(409, "Thirty agents is the most BoxPilot keeps. Delete one first.", "agent_limit");
    const values = base ? readParameters(base, params) : {};
    // A new agent moves to Claude when a run needs it, once Claude is connected (M45.4): one made from
    // a template, or from a definition that names no model. The templates name none of their own.
    // The form sends the template's own words back with its name: they are filled in here too.
    const given = base ? renderSpec(base, spec ?? base.spec, values) : spec ?? {};
    const routed = !spec?.model?.route && cloud?.settings().connected ? { ...given, model: { ...(given.model ?? {}), route: "auto" } } : given;
    const normalized = wrapSpecError(() => normalizeSpec(routed));
    checkGrants(person, normalized, null);
    checkModel(person, normalized, null);
    refuseReservedName(normalized.name);
    const agent = store.createAgent({ spec: normalized, template: base?.id ?? null, createdBy: person.id, nextRunAt: nextRunFor(normalized) });
    // The template as it was taken, so a later BoxPilot can tell its own changes from the maker's (M69).
    if (base) store.setTemplateBase(agent.id, { template: base.id, params: values, spec: shippedSpec(base, values, normalized) });
    if (base && templateQuestions[base.id]?.length) store.setQuestions(agent.id, renderSpec(base, templateQuestions[base.id], values), { updatedBy: person.id });
    if (base) seedAgentExamples(agent);
    audit("agents.created", { actorId: person.id, subjectId: agent.id, details: { template: base?.id ?? null, name: normalized.name, ...(Object.keys(values).length ? { params: values } : {}) } });
    return presentAgent(person, agent, { detail: true });
  }

  /**
   * @param {any} caller
   * @param {string} agentId
   * @param {{ spec?: any, note?: string | null }} [body]
   */
  function updateAgent(caller, agentId, { spec, note = null } = {}) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    const normalized = wrapSpecError(() => normalizeSpec(spec));
    if (specText(normalized) === specText(agent.spec)) return { ...presentAgent(person, agent, { detail: true }), unchanged: true };
    checkGrants(person, normalized, agent.spec);
    checkModel(person, normalized, agent.spec);
    refuseReservedName(normalized.name, agent.spec.name);
    const version = store.addVersion(agent.id, { spec: normalized, note: typeof note === "string" ? clip(note.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), 200) || null : null, createdBy: person.id, nextRunAt: nextRunFor(normalized) });
    audit("agents.updated", { actorId: person.id, subjectId: agent.id, details: { version, fields: diffSpecs(agent.spec, normalized).map((change) => change.field) } });
    forgetFindingsIfUnshared(agent, normalized);
    return presentAgent(person, store.getAgent(agent.id), { detail: true });
  }

  /**
   * Grants (M45.5): each held to the registry's rules, and raised only by the owner. A grant lets the
   * agent change the server in its maker's name without them, so it is the owner's to give; anyone
   * who may edit the agent may take one away or lower it.
   */
  function checkGrants(person, next, previous) {
    const grants = grantsOf(next);
    for (const [operationId, level] of Object.entries(grants)) {
      const problem = grantProblem(registry.get(operationId), level);
      if (problem) refuse(400, `${operationId}: ${problem}`, "invalid_agent");
    }
    const before = grantsOf(previous);
    const raised = Object.entries(grants).some(([operationId, level]) => grantRaised(before[operationId], level));
    if (raised && person.role !== "owner") refuse(403, "Only the owner gives an agent leave to carry out operations", "forbidden");
  }

  /**
   * Where an agent's data goes (M72) is held like a grant: only the owner sends more of it to Claude.
   * An operator could otherwise point an agent of their own at Claude, as-is, with the owner's
   * documents, and every operator-gated read its tools make would leave the box unredacted. Raising
   * means the route moving towards Claude (local, then auto, then claude), the data policy to as-is,
   * or Claude reading documents or answering viewers turned on. Anyone who may edit the agent may
   * lower any of them, and a value left as it was stands, so an edit that leaves them alone is never
   * refused.
   * A new or imported agent is measured against what BoxPilot would give it unasked: auto once
   * Claude is connected (M45.4), local otherwise; redacted; both switches off.
   */
  function checkModel(person, next, previous) {
    if (person.role === "owner") return;
    const was = previous?.model ?? defaultModel();
    const model = next?.model ?? {};
    // An unknown value counts as a raise: a route added to spec.mjs and not here fails closed.
    const towards = (order, before, after) => {
      const to = order.indexOf(after ?? order[0]);
      return to < 0 || to > Math.max(order.indexOf(before ?? order[0]), 0);
    };
    const raised = towards(["local", "auto", "claude"], was.route, model.route)
      || towards(["redacted", "as-is"], was.dataPolicy, model.dataPolicy)
      || (model.claudeReadsDocuments === true && was.claudeReadsDocuments !== true)
      || (model.claudeForViewers === true && was.claudeForViewers !== true);
    if (raised) refuse(403, "Only the owner chooses where an agent's data goes: whether it reaches Claude, unredacted, or with the owner's documents", "forbidden");
  }

  /** What BoxPilot gives an agent's model unasked, as checkModel measures a new one. */
  const defaultModel = () => ({ route: cloud?.settings().connected ? "auto" : "local", dataPolicy: "redacted", claudeForViewers: false, claudeReadsDocuments: false });

  /** operatorRaisedAgents over every saved agent: what Repair lists for the owner (audit S17). */
  function agentsRaisedByOperators() {
    return operatorRaisedAgents({ agents: store.listAgents(), versionOf: (agentId, version) => store.getVersion(agentId, version), accountOf });
  }

  /**
   * The owner's fix for an agent operatorRaisedAgents lists: just those fields go back to the
   * default, in a version of their own, and everything else stays. Owner only, as raising is, and
   * never run unasked: the owner may want the agent to keep reaching Claude, by saving it themselves.
   * @param {any} caller
   * @param {string} agentId
   */
  function lowerRaisedModel(caller, agentId) {
    const person = personOf(caller);
    if (person.role !== "owner") refuse(403, "Only the owner chooses where an agent's data goes", "forbidden");
    const agent = agentFor(person, agentId, { edit: true });
    const raised = operatorRaisedAgents({ agents: [agent], versionOf: (id, version) => store.getVersion(id, version), accountOf })[0];
    if (!raised) return { ...presentAgent(person, agent, { detail: true }), unchanged: true, lowered: [] };
    const base = defaultModel();
    const model = { ...agent.spec.model };
    for (const field of raised.fields) model[field] = base[field];
    const normalized = wrapSpecError(() => normalizeSpec({ ...agent.spec, model }));
    const version = store.addVersion(agent.id, { spec: normalized, note: "Lowered: only the owner chooses where an agent's data goes", createdBy: person.id, nextRunAt: nextRunFor(normalized) });
    audit("agents.updated", { actorId: person.id, subjectId: agent.id, details: { version, fields: raised.fields.map((field) => `model.${field}`), lowered: true } });
    return { ...presentAgent(person, store.getAgent(agent.id), { detail: true }), lowered: raised.fields };
  }

  /** Sharing turned off (M44): what it shared is forgotten, so nobody reads it after the owner said no. */
  function forgetFindingsIfUnshared(agent, spec) {
    if (sharingFor(agent).shareFindings && !sharingFor(agent, spec).shareFindings) store.deleteFindings(agent.id);
  }

  /**
   * @param {any} caller
   * @param {string} agentId
   * @param {{ version?: number | string }} [body]
   */
  function rollbackAgent(caller, agentId, { version } = {}) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    const target = store.getVersion(agent.id, Number(version));
    if (!target) refuse(404, "That version does not exist", "version_not_found");
    if (target.version === agent.version) refuse(409, "That is already the current version", "version_current");
    checkGrants(person, target.spec, agent.spec);
    checkModel(person, target.spec, agent.spec);
    refuseReservedName(target.spec.name, agent.spec.name);
    const next = store.addVersion(agent.id, { spec: target.spec, note: `Rolled back to version ${target.version}`, createdBy: person.id, nextRunAt: nextRunFor(target.spec) });
    audit("agents.rolled-back", { actorId: person.id, subjectId: agent.id, details: { to: target.version, version: next } });
    forgetFindingsIfUnshared(agent, target.spec);
    return presentAgent(person, store.getAgent(agent.id), { detail: true });
  }

  function deleteAgent(caller, agentId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    for (const run of store.activeRuns().filter((entry) => entry.agentId === agent.id)) runEnded(store.finishRun(run.id, { state: run.state === "running" ? "killed" : "cancelled", reason: "The agent was deleted" }));
    store.deleteAgent(agent.id);
    audit("agents.deleted", { actorId: person.id, subjectId: agent.id, details: { name: agent.name } });
    return { deleted: true };
  }

  function versionDetail(caller, agentId, version) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId);
    if (person.role === "viewer") refuse(403, "Viewers see an agent's answers, not how it is built", "forbidden");
    const target = store.getVersion(agent.id, Number(version));
    if (!target) refuse(404, "That version does not exist", "version_not_found");
    const previous = store.getVersion(agent.id, target.version - 1);
    return { version: { ...target, createdBy: ownActor(person, target.createdBy) }, changes: previous ? diffSpecs(previous.spec, target.spec) : [], againstCurrent: diffSpecs(target.spec, agent.spec) };
  }

  const wrapSpecError = (fn) => { try { return fn(); } catch (error) { if (error instanceof SpecError) throw new AgentError(400, error.message, error.code); throw error; } };
  /** A greeting or BoxPilot's own name, given as an agent's new name: refused (sweep 5). One it already had is kept. */
  const refuseReservedName = (name, before = null) => {
    const problem = before !== null && nameKey(name) === nameKey(before) ? null : reservedNameProblem(name);
    if (problem) refuse(400, problem, "reserved_name");
  };
  const nextRunFor = (spec) => nextScheduledRun(spec.triggers?.schedule, now())?.toISOString() ?? null;

  // ---- feedback on a run ----

  /** "Was this right?": thumbs up or down on a run, by whoever may see it; it feeds the evaluation. */
  /**
   * "Was this right?" A verdict counts toward the agent's accuracy by version and model. A "wrong"
   * with `expect` - words the right answer contains - also makes the question one of the agent's
   * own golden questions (M40), for whoever may change the agent: every evaluation asks it again.
   */
  /**
   * @param {any} caller
   * @param {string} runId
   * @param {{ verdict?: string, note?: string | null, expect?: any }} [body]
   */
  function giveFeedback(caller, runId, { verdict, note = null, expect = null } = {}) {
    const person = personOf(caller);
    const run = store.getRun(runId);
    if (!run || ["index", "describe"].includes(run.kind) || !canSeeRun(person, run)) refuse(404, "There is no run with that id", "run_not_found");
    if (!finishedStates.has(run.state)) refuse(409, "Say whether it was right once it has answered", "run_running");
    if (!["up", "down"].includes(verdict)) refuse(400, "Feedback is up or down", "invalid_feedback");
    const cleanNote = typeof note === "string" && note.trim() ? redact(clip(note.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), 300)) : null;
    const words = Array.isArray(expect) ? expect.filter((entry) => typeof entry === "string" && entry.trim()).map((entry) => redact(entry.replace(/[\u0000-\u001f\u007f]/g, " ").trim()).slice(0, 80)).slice(0, 5) : [];
    let added = null;
    if (words.length) {
      // A right answer is kept too (M109, audit QoL 8.2), with words it holds: one it lacks would fail
      // the answer that was just called right.
      const absent = verdict === "up" ? words.find((word) => !String(run.answer ?? "").toLowerCase().includes(word.toLowerCase())) : null;
      if (absent) refuse(400, `"${absent}" is not in this answer, so the answer would fail its own question. Pick words it holds.`, "invalid_feedback");
      const agent = store.getAgent(run.agentId);
      if (!agent || !canEdit(person, agent)) refuse(403, "Only whoever may change this agent adds to its evaluation", "forbidden");
      const question = String(run.question ?? "").trim();
      if (!question || run.kind === "eval") refuse(400, "Only a question someone asked becomes a golden question", "invalid_feedback");
      const current = store.getQuestions(agent.id) ?? templateQuestions[agent.template] ?? [];
      const same = current.find((entry) => entry.question.toLowerCase() === question.slice(0, 300).toLowerCase());
      // eslint-disable-next-line boxpilot/use-the-injected-clock -- an id, not a date: nothing reads it back as a time.
    const kept = same ? current.map((entry) => (entry === same ? { ...entry, expect: { includes: words } } : entry)) : [...current, { id: `q${Date.now().toString(36)}`, question: question.slice(0, 300), expect: { includes: words } }];
      const normalized = normalizeQuestions(kept, { known: current });
      store.setQuestions(agent.id, normalized, { updatedBy: person.id });
      added = { questionId: normalized.find((entry) => entry.question.toLowerCase() === question.slice(0, 300).toLowerCase())?.id ?? null };
      audit("agents.evaluation.changed", { actorId: person.id, subjectId: agent.id, details: { questions: normalized.length, fromFeedback: run.id } });
    }
    const given = store.setFeedback(run.id, { agentId: run.agentId, version: run.version, model: run.flags?.model ?? null, verdict, note: cleanNote, givenBy: person.id });
    audit("agents.feedback", { actorId: person.id, subjectId: run.id, details: { agentId: run.agentId, version: run.version, verdict } });
    // A thumbs up keeps the run as an example (M46); a thumbs down takes one back.
    if (verdict === "up") rememberExample(run, "thumbs-up");
    else store.deleteExampleOfRun(run.agentId, run.id);
    return { verdict: given.verdict, note: given.note, mine: true, ...(added ? { addedToEvaluation: added } : {}) };
  }

  // ---- export and import ----

  function exportAgent(caller, agentId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    audit("agents.exported", { actorId: person.id, subjectId: agent.id });
    return exportDefinition(agent, { questions: store.getQuestions(agent.id) ?? templateQuestions[agent.template] ?? [], productVersion, now: now() });
  }

  /**
   * @param {any} caller
   * @param {{ definition?: any }} [body]
   */
  function importAgent(caller, { definition } = {}) {
    const person = personOf(caller);
    if (!["owner", "operator"].includes(person.role)) refuse(403, "Only the owner and operators make agents", "forbidden");
    let read;
    try { read = readDefinition(definition); } catch (error) { refuse(error.status ?? 400, error.message, error.code ?? "invalid_definition"); }
    if (store.listAgents().length >= 30) refuse(409, "Thirty agents is the most BoxPilot keeps. Delete one first.", "agent_limit");
    checkModel(person, read.spec, null);
    refuseReservedName(read.spec.name);
    const agent = store.createAgent({ spec: read.spec, template: read.template, createdBy: person.id, nextRunAt: nextRunFor(read.spec) });
    let questions = [];
    // One by one (M109): a question refused under a newer rule leaves out only itself.
    const fits = (question) => { try { normalizeQuestions([question]); return true; } catch { return false; } };
    try { questions = Array.isArray(read.questions) ? normalizeQuestions(read.questions.slice(0, 10).filter(fits)) : []; } catch { questions = []; }
    if (questions.length) store.setQuestions(agent.id, questions, { updatedBy: person.id });
    audit("agents.imported", { actorId: person.id, subjectId: agent.id, details: { name: read.spec.name, template: read.template, questions: questions.length } });
    return presentAgent(person, store.getAgent(agent.id), { detail: true });
  }

  // ---- webhooks: another system (n8n, for one) starts an agent ----

  const webhookFires = new Map();

  /** A webhook token, shown once; only its digest is kept. The caller chooses only when, never what. */
  function mintAgentWebhook(caller, agentId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    if (!agent.spec.triggers?.webhook) refuse(409, `Turn on "a webhook" among ${agent.name}'s triggers first`, "webhook_off");
    const token = randomBytes(32).toString("base64url");
    store.setWebhook(agent.id, digestToken(token));
    audit("agents.webhook.minted", { actorId: person.id, subjectId: agent.id });
    return { token, path: `/api/v1/hooks/agents/${agent.id}/${token}` };
  }

  function clearAgentWebhook(caller, agentId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    store.setWebhook(agent.id, null);
    audit("agents.webhook.cleared", { actorId: person.id, subjectId: agent.id });
    return { removed: true };
  }

  /**
   * A webhook call: "accepted" | "not-found" | "rate-limited". A wrong token, a missing agent and a
   * paused or webhook-less agent answer alike, so the URL cannot be probed. Nothing in the request
   * reaches the run: the agent does its job, under its maker's authority, as a schedule would. What
   * the caller called itself (`source`, its User-Agent) is kept in the audit entry and nowhere else:
   * in the run's title it was a sentence of the caller's choosing in the model's prompt.
   */
  function fireAgentWebhook(agentId, token, { source = null } = {}) {
    const agent = store.getAgent(agentId);
    if (!agent || !agent.webhookHash || !agent.spec.triggers?.webhook || typeof token !== "string" || !token.length || token.length > 200) return "not-found";
    const presented = Buffer.from(digestToken(token));
    const stored = Buffer.from(agent.webhookHash);
    if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return "not-found";
    const recent = (webhookFires.get(agent.id) ?? []).filter((at) => now().getTime() - at < 60_000);
    if (recent.length >= limits.webhookFiresPerMinute) { webhookFires.set(agent.id, recent); return "rate-limited"; }
    webhookFires.set(agent.id, [...recent, now().getTime()]);
    const queued = enqueueSystem(agent, "webhook", { title: "A webhook" });
    audit("agents.webhook.fired", { actorId: agent.createdBy, subjectId: agent.id, details: { queued: Boolean(queued.run), skipped: queued.skipped ?? null, source: source ? clip(String(source).replace(/[^\w .:-]/g, ""), 40) : null } });
    return "accepted";
  }

  return { createAgent, updateAgent, rollbackAgent, deleteAgent, versionDetail, nextRunFor, giveFeedback, exportAgent, importAgent, mintAgentWebhook, clearAgentWebhook, fireAgentWebhook, agentsRaisedByOperators, lowerRaisedModel };
}
