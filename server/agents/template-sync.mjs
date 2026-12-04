/**
 * A template's spec kept beside each agent made from it (M69). Every change BoxPilot made to its
 * templates since M43 needed a hand-written migration (migrations.mjs) that compared an agent's
 * lines with the old words, one template at a time. Now the template as the agent took it (its
 * base, with the parameters it was made with) is stored, and at each start the template as it
 * ships is compared with both: a field the maker never changed takes the template's new value;
 * a field both changed is "behind its template", shown as a diff the maker settles field by field.
 * Part of the agents service (service.mjs), which hands it what it uses.
 */
import { normalizeSpec } from "./spec.mjs";
import { toolById } from "./tool-catalog.mjs";
import { templateById } from "./templates.mjs";
import { clip, refuse } from "./common.mjs";

/** The fields a template follows key by key; any other is one value. */
const keyed = new Set(["tools", "budget", "triggers", "outputs", "memory", "knowledge", "prompt"]);
/** What a template never sets once the agent exists: its name and model are the maker's, its sharing has its own switches. */
const ownFields = new Set(["name", "model", "sharing"]);

/** JSON with each object's keys sorted, so two specs written in another order compare equal. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}
const same = (a, b) => canonical(a) === canonical(b);

const get = (spec, path) => path.reduce((value, key) => (value && typeof value === "object" ? value[key] : undefined), spec);
function put(spec, path, value) {
  let at = spec;
  for (const key of path.slice(0, -1)) {
    if (!at[key] || typeof at[key] !== "object") at[key] = {};
    at = at[key];
  }
  if (value === undefined) delete at[path.at(-1)];
  else at[path.at(-1)] = structuredClone(value);
}

/** Every field the three specs hold, as paths: ["job"], ["tools", "help.where"], ["prompt", "steps"]. */
function fieldsOf(...specs) {
  const top = new Set(specs.flatMap((spec) => Object.keys(spec ?? {})));
  const paths = [];
  for (const key of [...top].sort()) {
    if (ownFields.has(key)) continue;
    if (!keyed.has(key)) { paths.push([key]); continue; }
    const inner = new Set(specs.flatMap((spec) => Object.keys(spec?.[key] ?? {})));
    for (const sub of [...inner].sort()) paths.push([key, sub]);
  }
  return paths;
}

/**
 * The rules as a set: a line the template dropped goes where the agent still has it, a line it
 * added comes in after the template line before it (or last), and the maker's own lines stay. A
 * rule is one sentence of advice, so two agents' worth of them can stand side by side; the steps
 * are an order and are not merged this way.
 */
function mergeRules(base = [], template = [], current = []) {
  const removed = new Set(base.filter((line) => !template.includes(line)));
  const added = template.filter((line) => !base.includes(line));
  const merged = current.filter((line) => !removed.has(line));
  template.forEach((line, index) => {
    if (!added.includes(line) || merged.includes(line)) return;
    const before = template.slice(0, index).reverse().find((earlier) => merged.includes(earlier));
    if (before === undefined) merged.push(line);
    else merged.splice(merged.indexOf(before) + 1, 0, line);
  });
  return merged;
}

/**
 * The three-way comparison: `base` the template as the agent took it, `template` as it ships now,
 * `current` the agent. Returns the agent with the template's changes it can take, the base moved
 * on for every field settled, the fields taken, and the fields both changed.
 *
 * @param {{ base: any, template: any, current: any }} specs
 */
export function mergeTemplate({ base, template, current }) {
  const spec = structuredClone(current);
  const nextBase = structuredClone(base);
  const applied = [];
  const conflicts = [];
  for (const path of fieldsOf(base, template, current)) {
    const [was, theirs, mine] = [get(base, path), get(template, path), get(current, path)];
    if (same(was, theirs)) continue;
    const field = path.join(".");
    if (field === "prompt.rules") {
      const merged = mergeRules(was ?? [], theirs ?? [], mine ?? []);
      if (!same(merged, mine)) { put(spec, path, merged); applied.push(field); }
      put(nextBase, path, theirs);
      continue;
    }
    if (same(mine, theirs)) { put(nextBase, path, theirs); continue; }
    if (same(mine, was)) { put(spec, path, theirs); put(nextBase, path, theirs); applied.push(field); continue; }
    conflicts.push({ field, mine: mine ?? null, template: theirs ?? null, was: was ?? null });
  }
  return { spec, base: nextBase, applied, conflicts };
}

// ---- parameters (the app, the drive), chosen when an agent is made ----

/** A drive is a mount point: an absolute path, no "..", nothing a shell or a prompt reads as more. */
const drivePattern = /^\/(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._/ -]{0,199}$/;

/**
 * The parameters an agent is made with, checked against what its template asks: each one given or
 * its default, an app among the template's choices, a drive a plain mount path. Nothing else.
 *
 * @param {any} template
 * @param {any} given
 */
export function readParameters(template, given) {
  const asked = template?.parameters ?? [];
  if (given !== null && given !== undefined && (typeof given !== "object" || Array.isArray(given))) refuse(400, "Parameters are a set of named values", "invalid_agent");
  const input = given ?? {};
  for (const key of Object.keys(input)) if (!asked.some((parameter) => parameter.id === key)) refuse(400, `${template?.title ?? "This template"} takes no "${clip(key, 40)}"`, "invalid_agent");
  const values = {};
  for (const parameter of asked) {
    const raw = input[parameter.id] ?? parameter.default ?? null;
    const value = typeof raw === "string" ? raw.trim() : raw;
    if (parameter.kind === "app") {
      if (!parameter.choices.some((choice) => choice.id === value)) refuse(400, `${parameter.label}: choose one of ${parameter.choices.map((choice) => choice.name).join(", ")}`, "invalid_agent");
    } else if (parameter.kind === "drive") {
      if (typeof value !== "string" || !drivePattern.test(value) || value === "/") refuse(400, `${parameter.label}: give the drive's mount point, such as /mnt/media`, "invalid_agent");
    } else {
      refuse(400, `${parameter.label} is not a parameter BoxPilot knows`, "invalid_agent");
    }
    values[parameter.id] = value;
  }
  return values;
}

/**
 * `spec` with its parameters filled in: {{app}} is the app's id, {{app.name}} its name, {{drive}}
 * the mount point. A template without parameters comes back as it was.
 *
 * @param {any} template
 * @param {any} spec
 * @param {Record<string, string>} values
 */
export function renderSpec(template, spec, values) {
  const asked = template?.parameters ?? [];
  if (!asked.length) return structuredClone(spec);
  const words = {};
  for (const parameter of asked) {
    const value = values?.[parameter.id] ?? parameter.default;
    words[parameter.id] = value;
    if (parameter.kind === "app") words[`${parameter.id}.name`] = parameter.choices.find((choice) => choice.id === value)?.name ?? value;
  }
  const fill = (text) => text.replace(/\{\{([a-z]+(?:\.name)?)\}\}/g, (match, key) => (key in words ? words[key] : match));
  const walk = (value) => (typeof value === "string" ? fill(value) : Array.isArray(value) ? value.map(walk) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [fill(key), walk(inner)])) : value);
  return walk(spec);
}

/**
 * The template as it ships, filled in with `values` and given the agent's own name and sharing:
 * what an agent made from it today would hold. Null without a template.
 *
 * @param {any} template
 * @param {Record<string, string>} values
 * @param {any} agentSpec
 */
export function shippedSpec(template, values, agentSpec) {
  if (!template) return null;
  return normalizeSpec({ ...renderSpec(template, template.spec, values), name: agentSpec.name, sharing: agentSpec.sharing });
}

// ---- how a field is shown ----

const fieldWords = {
  purpose: "Purpose", job: "Job", successCriteria: "Success criteria", instructions: "Instructions", audience: "Who may ask it",
  escalation: "Escalation", allow: "What it may look at", orchestration: "Hand-offs",
  "prompt.rules": "Rules", "prompt.steps": "Steps", "prompt.output": "How it answers", "prompt.escalate": "When it says it needs a person",
};
/** A field in the words the Build tab uses. */
export function fieldLabel(field) {
  if (fieldWords[field]) return fieldWords[field];
  const [top, key] = field.split(/\.(.+)/);
  if (top === "tools") return `Tool: ${toolById(key)?.title ?? key}`;
  const tops = { budget: "Limit", triggers: "When it runs", outputs: "What it leaves", memory: "Memory", knowledge: "Knowledge", prompt: "Prompt" };
  return tops[top] ? `${tops[top]}: ${key}` : field;
}
/** A value as lines a person reads: a list one line each, an object its settings. */
export function fieldText(value) {
  if (value === null || value === undefined) return "(none)";
  if (Array.isArray(value)) return value.length ? value.map((entry) => (typeof entry === "string" ? entry : canonical(entry))).join("\n") : "(none)";
  if (typeof value === "object") return Object.entries(value).filter(([, inner]) => inner !== undefined).map(([key, inner]) => `${key}: ${typeof inner === "object" ? canonical(inner) : String(inner)}`).join("\n") || "(none)";
  return String(value);
}

/**
 * @param {{
 *   store: any, audit: BoxPilot.Agents.Audit,
 *   personOf: BoxPilot.Agents.PersonOf,
 *   agentFor: (caller: any, id: string, options?: { edit?: boolean }) => any,
 *   presentAgent: (caller: any, agent: any, options?: { detail?: boolean }) => any,
 *   nextRunFor: (spec: any) => string | null,
 *   sharingFor: (agent: any, spec?: any) => any,
 *   logFailure?: (key: string, error: unknown) => void,
 * }} deps `logFailure`: says an agent whose template could not be compared, by the agent's id.
 */
export function createTemplateSync({ store, audit, personOf, agentFor, presentAgent, nextRunFor, sharingFor, logFailure = () => {} }) {
  const shipped = (agent, values) => (agent?.template ? shippedSpec(templateById(agent.template), values, agent.spec) : null);

  /**
   * At each start: every agent made from a template takes the changes its maker left alone, as a
   * version of its own that says BoxPilot made it. An agent made before M69 has no base: the
   * template as it ships now is taken for it, since the hand-written migrations brought each one
   * up to that before this ran; its differences are its maker's.
   */
  function sync() {
    let changed = 0;
    for (const agent of store.listAgents()) {
      if (!agent.template) continue;
      try {
        const record = store.templateBaseOf(agent.id);
        const theirs = shipped(agent, record?.params ?? {});
        if (!theirs) continue;
        if (!record) { store.setTemplateBase(agent.id, { template: agent.template, params: {}, spec: theirs }); continue; }
        const { spec, base, applied } = mergeTemplate({ base: record.spec, template: theirs, current: agent.spec });
        if (applied.length) {
          const normalized = normalizeSpec({ ...spec, sharing: sharingFor(agent, spec) });
          const version = store.addVersion(agent.id, { spec: normalized, note: `BoxPilot brought it in line with its template: ${applied.map(fieldLabel).join(", ")}`, createdBy: null, nextRunAt: agent.nextRunAt ?? nextRunFor(normalized) });
          if (version) { audit("agents.updated", { subjectId: agent.id, details: { version, fields: applied, by: "boxpilot" } }); changed += 1; }
        }
        if (!same(base, record.spec)) store.setTemplateBase(agent.id, { ...record, spec: base });
      } catch (error) { logFailure(agent.id, error); }
    }
    return changed;
  }

  /** What `agent`'s template changed that its maker changed too: each field, theirs and the template's. Empty when none. */
  function changesOf(agent) {
    const record = agent?.template ? store.templateBaseOf(agent.id) : null;
    if (!record) return [];
    let theirs = null;
    try { theirs = shipped(agent, record.params); } catch { return []; }
    if (!theirs) return [];
    return mergeTemplate({ base: record.spec, template: theirs, current: agent.spec }).conflicts
      .map((conflict) => ({ field: conflict.field, label: fieldLabel(conflict.field), mine: fieldText(conflict.mine), template: fieldText(conflict.template) }));
  }

  /**
   * The maker settles a field behind its template: "template" takes the template's value as a new
   * version, "mine" keeps theirs and stops asking. `field` "*" settles every one the same way.
   *
   * @param {any} caller
   * @param {string} agentId
   * @param {{ field?: unknown, take?: unknown }} [body]
   */
  function settleTemplate(caller, agentId, { field = null, take = null } = {}) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    if (take !== "template" && take !== "mine") refuse(400, "Take the template's, or keep yours", "invalid_decision");
    const record = agent.template ? store.templateBaseOf(agent.id) : null;
    const theirs = record ? shipped(agent, record.params) : null;
    if (!record || !theirs) refuse(409, "This agent has no template to compare with", "no_template");
    const { conflicts } = mergeTemplate({ base: record.spec, template: theirs, current: agent.spec });
    const chosen = field === "*" ? conflicts : conflicts.filter((conflict) => conflict.field === field);
    if (!chosen.length) refuse(409, "That field is not behind its template", "not_behind");
    const spec = structuredClone(agent.spec);
    const base = structuredClone(record.spec);
    for (const conflict of chosen) {
      const path = conflict.field.split(/\.(.+)/).filter(Boolean);
      if (take === "template") put(spec, path, conflict.template ?? undefined);
      put(base, path, conflict.template ?? undefined);
    }
    const fields = chosen.map((conflict) => conflict.field);
    if (take === "template") {
      const normalized = normalizeSpec({ ...spec, sharing: sharingFor(agent, spec) });
      store.addVersion(agent.id, { spec: normalized, note: `Took its template's ${fields.map((entry) => fieldLabel(entry).toLowerCase()).join(", ")}`, createdBy: person.id, nextRunAt: nextRunFor(normalized) });
    }
    store.setTemplateBase(agent.id, { ...record, spec: base });
    audit("agents.template.settled", { actorId: person.id, subjectId: agent.id, details: { take, fields } });
    return presentAgent(person, store.getAgent(agent.id), { detail: true });
  }

  /** The parameters an agent was made with, for what its schedule waits on (app-needs.mjs). */
  const parametersOf = (agent) => (agent?.template ? store.templateBaseOf(agent.id)?.params ?? {} : {});

  return { sync, changesOf, settleTemplate, parametersOf };
}
