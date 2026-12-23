import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type MutableRefObject, type ReactNode } from "react";
import { relativeTime } from "../../home/format";
import { Button, Checkbox, CodeBlock, CopyButton, Facts, Field, Notice, Panel, Segmented, Select, Sheet, StatusChip, Switch, Table, Tag, TextInput, Textarea, saveFile, type TableColumn } from "../../ui";
import { agentsApi, installedApps, type AgentDetail, type AgentUse, type AppChoice, type AgentSpec, type AgentSummary, type AgentVersion, type Catalog, type ChatKind, type ChatOutput, type ChatOutputs, type GrantLevel, type ModelRoute, type OutputField, type Schedule, type SpecChange, type Template, type TemplateChange, type ToolInfo, type ToolPermission, type VersionDetail } from "./api";
import { ConfirmSheet } from "./Confirm";
import { duration, errorText, fileStem, limitNames, minutesOf, pagesWords, scheduleWords, secondsOf, triggerWords } from "./format";
import { ContextUse, PerRunUse, TodayUse } from "./LimitUse";

/*
 * The Agent Builder (M37), in the order an agent is built:
 * 1. Scope: one specific job and how the owner will know it did it; the Builder warns when the scope
 *    reads like "do everything".
 * 2. The system prompt, structured: rules, operational steps, the output format (text, or JSON with
 *    named fields the answer is checked against), what to escalate - templates prefill it, and it
 *    is versioned with line diffs.
 * 3. Data and tools: who may ask it, what it reads, each tool from the registry with its category,
 *    cost and permission, and the apps and operations it may touch.
 * 4. When it runs, 5. its limits (a day's and a run's), 6. what it leaves (notes, the digest, cards,
 *    the team chat, what it hands to a person), 7. its model, 8. its memory, and 9. its team: whether
 *    it shares its findings with the other agents and uses theirs (M44), and a supervisor that hands
 *    subtasks to specialists.
 * A template's button asks for the agent's name first; nothing is made until "Make it".
 * Then test it in the console. Saving makes a new version; every version compares field by field
 * and can be rolled back to. An agent exports as JSON and imports back.
 */

export interface BuilderProps {
  agentId: string | null;
  agents: AgentSummary[];
  catalog: Catalog | null;
  canCreate: boolean;
  /** M45.5: whether this person may give an agent leave to carry out operations (the owner). */
  canGrant?: boolean;
  csrfToken: string;
  now: number;
  /** `template` is what it was made from: the Documentation Writer is offered its first pages at once. */
  onCreated: (agentId: string, template?: string | null) => void;
  onChanged: () => void;
  onDeleted: () => void;
  onTest: (agentId: string) => void;
  /** Told whether the form holds changes that are not saved, so the page can ask before another tab drops them. */
  onDirty?: (dirty: boolean) => void;
  /**
   * M111: the page's agent bar picks another agent or a new one through this, so the form's own
   * "Save, then switch" asks first. Set while an agent is open; null otherwise.
   */
  leaveRef?: MutableRefObject<((label: string, go: () => void) => void) | null>;
}

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const knowledgeWords: Record<keyof AgentSpec["knowledge"], string> = { docs: "BoxPilot's documents", registry: "Registered operations", catalog: "The app catalog", notes: "Its own notes, and pages kept for everyone", documents: "Your documents" };
// Its notes are under Memory, with what they depend on (M111, audit design 7.3).
const outputWords = { digest: "A daily digest on Home and Ops", proposals: "Cards with a plan to approve" } as const;

/** Its team chat (M38): each kind on by default, to the connection's channel under its own name. */
const chatKinds: readonly ChatKind[] = ["findings", "logs", "knowledge"];
const chatWords: Record<ChatKind, { label: string; description: string; channel: string }> = {
  findings: { label: "Findings", description: "Answers, digests and cards", channel: "agent-findings" },
  logs: { label: "Logs", description: "Each run's trace", channel: "agent-logs" },
  knowledge: { label: "Knowledge", description: "The notes it keeps", channel: "agent-knowledge" },
};
const defaultChat: ChatOutputs = { findings: { enabled: true, channel: null, topic: null }, logs: { enabled: true, channel: null, topic: null }, knowledge: { enabled: true, channel: null, topic: null } };
/** An agent saved before M38 has none stored: every output on, as the server reads it. */
const chatOf = (spec: AgentSpec): ChatOutputs => ({ ...defaultChat, ...(spec.outputs.chat ?? {}) });
const escalationWords: Record<keyof AgentSpec["escalation"], { label: string; description: string }> = {
  lowConfidence: { label: "When it is unsure what was meant", description: "A card when it is less than half sure it understood." },
  limits: { label: "When it reaches a limit", description: "A card when it runs out of tool rounds, time or thinking time." },
  actions: { label: "When something needs doing", description: "A plan you approve, unless an operation it uses has your leave to run." },
  risk: { label: "When something looks risky", description: "A card and a notification when what it read looked like an instruction." },
};
/**
 * The five limits in plain words, in the two rows the form draws: what a day may use, and what one
 * run may. "minutes" are kept and saved in seconds, as the server has them; the field converts.
 */
type BudgetKey = keyof AgentSpec["budget"];
const limitRows: ReadonlyArray<{ title: string; limits: ReadonlyArray<{ key: BudgetKey; label: string; unit: "runs" | "rounds" | "tokens" | "minutes" }> }> = [
  { title: "Each day", keys: ["runsPerDay", "modelSecondsPerDay"] as const },
  { title: "Each run", keys: ["stepsPerRun", "tokensPerRun", "runSeconds"] as const },
].map(({ title, keys }) => ({ title, limits: keys.map((key) => ({ key, ...limitNames[key] })) }));
/** What each model choice does, said under it (M45.3, M45.4). */
const routeHints: Record<ModelRoute, string> = {
  local: "Every run stays on this server.",
  auto: "It plans on this server and moves to Claude when its plan is unsure, proposes a change, or is too long for the local model. An answer that comes out cut short or not matching its tools is asked again on Claude. Needs Claude connected on the Agents page; until then, the local model answers.",
  claude: "Claude runs only once it is connected on the Agents page, and never past its monthly cap; until then, and after, the local model answers.",
};
const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
// "Ask" kept for asking a question (M111, audit design 2.2): a tool used only on runs a person asked
// is "On questions only", and leave that waits for a person "Needs approval". The stored values are
// unchanged (`ask`), so saved agents and exported files read as before.
const permissionOptions = [{ value: "auto" as const, label: "On" }, { value: "ask" as const, label: "On questions only" }, { value: "off" as const, label: "Off" }];
const article = (word: string) => (/^[aeiou]/i.test(word) || /^IT\b/.test(word) ? "an" : "a");

// ---- the templates, and importing a definition ----

/**
 * The agent's name, asked before it exists. A template's button used to make an agent at once, which
 * left agents nobody had named. "Make it" makes it under this name; Cancel, Escape and Close make
 * nothing.
 */
/** The defaults a template's parameters start at (M69). */
const parameterDefaults = (template: Template): Record<string, string> => Object.fromEntries((template.parameters ?? []).map((parameter) => [parameter.id, parameter.default ?? ""]));

/** A template's words with its parameters filled in, as the server fills them when the agent is made. */
function fillIn(text: string, template: Template, values: Record<string, string> = parameterDefaults(template)): string {
  if (!template.parameters?.length) return text;
  return text.replace(/\{\{([a-z]+)(\.name)?\}\}/g, (match, id: string, name?: string) => {
    const parameter = template.parameters?.find((entry) => entry.id === id);
    if (!parameter) return match;
    const value = values[id] ?? parameter.default ?? "";
    return name ? parameter.choices?.find((choice) => choice.id === value)?.name ?? value : value;
  });
}

function NameSheet({ template, csrfToken, onCreated, onClose }: { template: Template; csrfToken: string; onCreated: BuilderProps["onCreated"]; onClose: () => void }) {
  const blank = template.id === "blank";
  const [name, setName] = useState(blank ? "" : template.title);
  const [values, setValues] = useState<Record<string, string>>(() => parameterDefaults(template));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const asked = template.parameters ?? [];
  const make = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      // The server takes a name only inside a definition, beside the template it came from. Which
      // model runs it is left out, so the server still chooses: Claude when a run needs it, once connected.
      // The template's own words go back as they ship; the server fills in the parameters.
      const { route: _route, ...model } = template.spec.model;
      const agent = await agentsApi.create(csrfToken, { template: template.id, spec: { ...template.spec, name: name.trim(), model }, ...(asked.length ? { params: values } : {}) });
      onClose();
      onCreated(agent.id, agent.template);
    } catch (requestError) {
      setError(errorText(requestError, "The agent could not be made"));
      setBusy(false);
    }
  };
  return (
    <Sheet side="center" size="sm" kicker={blank ? "A blank agent" : `From the ${template.title} template`} title="Name your agent" onClose={onClose} onSubmit={() => void make()}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" busy={busy} disabled={!name.trim()}>Make it</Button></>}>
      <Field label="Name" required hint="You can change it later.">
        <TextInput value={name} maxLength={60} onValueChange={setName} />
      </Field>
      {asked.map((parameter) => parameter.kind === "app" ? (
        <Field key={parameter.id} label={parameter.label} hint={parameter.choices?.find((choice) => choice.id === values[parameter.id])?.present === false ? "Not on this server yet: its schedule waits until it is installed." : undefined}>
          <Select value={values[parameter.id] ?? ""} onValueChange={(value) => setValues((current) => ({ ...current, [parameter.id]: value }))}
            options={(parameter.choices ?? []).map((choice) => ({ value: choice.id, label: choice.present === false ? `${choice.name} (not installed)` : choice.name }))} />
        </Field>
      ) : (
        <Field key={parameter.id} label={parameter.label} hint="The drive's mount point, such as /mnt/media.">
          <TextInput value={values[parameter.id] ?? ""} maxLength={200} onValueChange={(value) => setValues((current) => ({ ...current, [parameter.id]: value }))} />
        </Field>
      ))}
      <p className="agents-template__job"><span className="agents-dim">Its job:</span> {fillIn(template.spec.job, template, values)}</p>
      <MissingApp template={template} />
      {error && <Notice tone="danger" live>{error}</Notice>}
    </Sheet>
  );
}

/** What a template's agent watches, when it is not on this server (M110): made anyway, its schedule waits. */
function MissingApp({ template }: { template: Template }) {
  if (template.needs?.present !== false) return null;
  return <p className="agents-template__needs">{template.needs.title} is not on this server. Its schedule waits until {template.needs.title} is installed; you can still ask it.</p>;
}

function TemplatePicker({ catalog, canCreate, csrfToken, onCreated }: Pick<BuilderProps, "catalog" | "canCreate" | "csrfToken" | "onCreated">) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The template whose agent is being named; nothing is made until its sheet says so.
  const [naming, setNaming] = useState<Template | null>(null);
  const file = useRef<HTMLInputElement | null>(null);
  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0];
    event.target.value = "";
    if (!chosen) return;
    setBusy("import");
    try {
      const agent = await agentsApi.importAgent(csrfToken, await chosen.text());
      setError(null);
      onCreated(agent.id, agent.template);
    } catch (requestError) {
      setError(errorText(requestError, "That file could not be imported"));
    } finally {
      setBusy(null);
    }
  };
  if (!catalog) return <Panel title="Templates" padded><p className="agents-quiet">Reading the templates…</p></Panel>;
  return (
    <Panel className="agents-templates" title="Start from a template" count={catalog.templates.length} meta="each becomes an agent you can change" padded
      actions={canCreate ? <>
        <input ref={file} type="file" accept="application/json,.json" className="agents-file" aria-label="An agent definition to import" onChange={(event) => void importFile(event)} />
        <Button variant="ghost" busy={busy === "import"} onClick={() => file.current?.click()}>Import from a file</Button>
      </> : undefined}>
      {error && <Notice tone="danger" live>{error}</Notice>}
      <div className="agents-templates__grid">
        {catalog.templates.map((template) => {
          const tools = Object.values(template.spec.tools).filter((permission) => permission !== "off").length;
          return (
            <article key={template.id} className="agents-template" aria-label={template.title}>
              <h3 className="agents-template__title">{template.title}{template.spec.orchestration?.supervisor ? <Tag tone="accent">supervisor</Tag> : null}</h3>
              <p className="agents-template__summary">{template.summary}</p>
              <p className="agents-template__job"><span className="agents-dim">Its job:</span> {fillIn(template.spec.job, template)}</p>
              <Facts>
                <b>{tools}</b> {tools === 1 ? "tool" : "tools"} · {triggerWords({ triggers: template.spec.triggers })} · asked by {template.spec.audience.join(", ")}
              </Facts>
              <MissingApp template={template} />
              {canCreate && <Button variant={template.id === "server-keeper" ? "primary" : "secondary"} onClick={() => setNaming(template)}>{template.id === "blank" ? "Start blank" : `Make ${article(template.title)} ${template.title}`}</Button>}
            </article>
          );
        })}
      </div>
      {naming && <NameSheet key={naming.id} template={naming} csrfToken={csrfToken} onCreated={onCreated} onClose={() => setNaming(null)} />}
    </Panel>
  );
}

// ---- the form ----

interface FormProps {
  draft: AgentSpec;
  setDraft: (update: (draft: AgentSpec) => AgentSpec) => void;
  catalog: Catalog;
  disabled: boolean;
  others: AgentSummary[];
  /** M45.5: whether this person may give or raise a grant (the owner); anyone who edits may lower one. */
  canGrant?: boolean;
  /** What is saved, so a tool turned off in this edit stays in the list until it is saved. */
  saved?: AgentSpec;
  /** The apps installed now, to pick from; null when the server could not say, and the ids are typed. */
  apps?: AppChoice[] | null;
  /** M67.2: what its last runs used, and today's use, each limit is drawn against. */
  use?: AgentUse | null;
  today?: AgentSummary["budgetToday"] | null;
}

/**
 * Its two findings switches (M44). A saved agent's spec comes with them resolved by the server and a
 * template's carries its own, so the defaults here are only for a blank draft.
 */
function sharingOf(spec: AgentSpec): { shareFindings: boolean; useFindings: boolean } {
  return { shareFindings: spec.sharing?.shareFindings ?? true, useFindings: spec.sharing?.useFindings ?? true };
}

function numberOf(text: string, fallback: number): number {
  const value = Number.parseInt(text, 10);
  return Number.isFinite(value) ? value : fallback;
}
const linesOf = (text: string) => text.split("\n");
const idList = (text: string) => text.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);

/**
 * Why a tool is off whatever its row says: the control it follows is off (M111, audit design 7.3).
 * The server turns these off as it saves; the form turns them off as the control changes, so what
 * is shown is what is saved, and says beside the tool which control it follows.
 */
function toolLock(toolId: string, spec: AgentSpec): string | null {
  const remembers = spec.memory.enabled;
  if ((toolId === "memory.search" || toolId === "notes.write") && !remembers) return "Off while it remembers nothing between runs (Memory)";
  if (toolId === "notes.write" && !spec.outputs.notes) return "Off while it writes no notes (Memory)";
  if (toolId === "plan.propose" && !spec.outputs.proposals) return "Off while it writes no cards with a plan (What it leaves)";
  if (toolId === "notify.owner" && spec.outputs.notify === "never") return "Off while it never tells the owner (What it leaves)";
  if (toolId === "agents.handoff" && !spec.orchestration.supervisor) return "Off unless it is a supervisor (Team)";
  if ((toolId === "operations.run" || toolId === "operations.plan") && !Object.keys(spec.allow.grants ?? {}).length) return "Off until it has leave for an operation (Data and tools)";
  return null;
}
const governedTools = ["memory.search", "notes.write", "plan.propose", "notify.owner", "agents.handoff", "operations.run", "operations.plan"];

/**
 * A change to the draft, with the tools that follow a control brought along: off as the control goes
 * off, as the server would save them, and on again as it comes back.
 */
function followControls(before: AgentSpec, after: AgentSpec): AgentSpec {
  let tools = after.tools;
  for (const id of governedTools) {
    const locked = toolLock(id, after);
    const use = tools[id] ?? "off";
    if (locked && use !== "off") tools = { ...tools, [id]: "off" };
    else if (!locked && toolLock(id, before) && use === "off") tools = { ...tools, [id]: "auto" };
  }
  return tools === after.tools ? after : { ...after, tools };
}

/**
 * A limit kept in seconds, shown and typed in minutes. The form's draft and what is saved stay in
 * seconds; only this field converts.
 */
function MinutesInput({ seconds, min, max, onSeconds }: { seconds: number; min: number; max: number; onSeconds: (seconds: number) => void }) {
  const [text, setText] = useState(() => minutesOf(seconds));
  // Discard changes, a roll back or another agent: the field shows the draft's number again. What is
  // being typed stays as typed while it stands for the same seconds ("1." for a minute). Done in the
  // render that sees the new seconds, not in an effect: an effect also ran once after mount, and a
  // keystroke that landed before it was flushed was put back to the saved minutes.
  const [shownFor, setShownFor] = useState(seconds);
  if (shownFor !== seconds) {
    setShownFor(seconds);
    setText((current) => (secondsOf(current) === seconds ? current : minutesOf(seconds)));
  }
  return (
    <TextInput mono type="number" step="any" min={minutesOf(min)} max={minutesOf(max)} value={text}
      onValueChange={(value) => { setText(value); const next = secondsOf(value); if (next !== null) onSeconds(next); }}
      onBlur={() => setText(minutesOf(seconds))} />
  );
}

function FormSection({ id, title, step, children, flush = false }: { id: string; title: string; step: number; children: ReactNode; flush?: boolean }) {
  return (
    <section className={`agents-form__section${flush ? " agents-form__section--flush" : ""}`} aria-labelledby={`agents-form-${id}`}>
      <h3 id={`agents-form-${id}`} className="agents-form__heading" tabIndex={-1}><span className="agents-form__step">{step}</span>{title}</h3>
      {children}
    </section>
  );
}

/**
 * The tools it uses, by category (M111, audit design 2.1): the forty rows, each description wrapping
 * to ten lines in a narrow cell, made "Data and tools" 6,000 px tall. Now only the tools that are on
 * (or were, before this edit) are rows; the rest are one "Add a tool" list. What each does is said
 * on request, and always to someone who can only read the form.
 */
function ToolTable({ draft, setDraft, catalog, disabled, saved }: FormProps & { saved: AgentSpec }) {
  const [described, setDescribed] = useState(false);
  const [adding, setAdding] = useState("");
  const order = Object.keys(catalog.categories ?? {});
  const categoryOf = (tool: ToolInfo) => tool.categoryTitle ?? catalog.categories?.[tool.category] ?? tool.category;
  const tools = [...catalog.tools].sort((a, b) => order.indexOf(a.category) - order.indexOf(b.category));
  const isOn = (tool: ToolInfo) => (draft.tools[tool.id] ?? "off") !== "off" || (saved.tools[tool.id] ?? "off") !== "off";
  const shown = tools.filter(isOn);
  const rest = tools.filter((tool) => !isOn(tool));
  const categories = [...new Set(shown.map((tool) => tool.category))];
  const set = (id: string, value: ToolPermission) => { if (!disabled) setDraft((current) => ({ ...current, tools: { ...current.tools, [id]: value } })); };
  const columns: Array<TableColumn<ToolInfo>> = [
    {
      id: "tool", header: "Tool", cell: (tool) => {
        const lock = toolLock(tool.id, draft);
        return (
          <span className="agents-tool">
            <span className="agents-tool__name"><span className="agents-tool__title">{tool.title}</span><code>{tool.id}</code></span>
            {(described || disabled) && <span className="agents-tool__description">{tool.description}</span>}
            {lock && <span className="agents-tool__lock">{lock}.</span>}
          </span>
        );
      },
    },
    {
      id: "facts", header: "Kind", hideOnPhone: true, cell: (tool) => (
        <span className="agents-tool__tags">
          {tool.role === "operator" ? <Tag tone="warning" title="An operator read: only for runs of the owner or an operator">operator</Tag> : null}
          {tool.role === "owner" ? <Tag tone="warning" title="An owner read: only for runs of the owner">owner</Tag> : null}
          <Tag tone={tool.cost === "heavy" ? "warning" : "neutral"}>{tool.cost}</Tag>
          {tool.writes && <Tag tone="info" title={tool.writes === "job" ? "Starts a job, only for an operation you gave it leave for: at once with leave that runs at once, after a person approves with leave that needs approval" : `Writes ${tool.writes}; never anything on the server`}>writes {tool.writes}</Tag>}
          {tool.defaultOff && <Tag tone="warning" title="Also needs the owner to turn it on for the whole server">opt-in</Tag>}
        </span>
      ),
    },
    {
      id: "permission", header: "Permission", className: "agents-tool__permission", cell: (tool) => (
        <Segmented<ToolPermission>
          label={`${tool.title}: permission`}
          value={draft.tools[tool.id] ?? "off"}
          onChange={(value) => set(tool.id, value)}
          options={permissionOptions.map((option) => ({ ...option, disabled: disabled || Boolean(toolLock(tool.id, draft)) }))}
        />
      ),
    },
  ];
  return (
    <div className="agents-tools">
      {!disabled && <Checkbox className="agents-tools__described" label="Say what each tool does" checked={described} onChange={setDescribed} />}
      {categories.map((category) => {
        const rows = shown.filter((tool) => tool.category === category);
        return (
          <div key={category} className="agents-tools__category">
            <h4 className="agents-tools__heading">{categoryOf(rows[0])}</h4>
            <Table caption={`${categoryOf(rows[0])}: tools and their permissions`} columns={columns} rows={rows} rowKey={(tool) => tool.id} />
          </div>
        );
      })}
      {!shown.length && <p className="agents-quiet">No tools are on: it answers only from what it is told.</p>}
      {!disabled && rest.length > 0 && (
        <div className="agents-tools__add">
          <Select aria-label="A tool to add" value={adding} placeholder={`Add a tool (${rest.length} more)`} onValueChange={setAdding}
            options={rest.map((tool) => { const lock = toolLock(tool.id, draft); return { value: tool.id, group: categoryOf(tool), disabled: Boolean(lock), label: lock ? `${tool.title}: ${lock.toLowerCase()}` : tool.title }; })} />
          <Button variant="secondary" disabled={!adding} onClick={() => { set(adding, "auto"); setAdding(""); }}>Add it</Button>
        </div>
      )}
    </div>
  );
}

/**
 * A list chosen from names (M111, audit QoL 2.1): the apps it may look at, the operations it may
 * propose. Typed ids saved a typo silently as an id that matched nothing. An id saved before and no
 * longer offered stays listed, by its id, to be removed. With nothing to choose from (an older
 * server, or the helper not answering), the ids are typed as before.
 */
function PickList({ label, what, chosen, options, disabled, onChange, placeholder }: {
  label: string; what: string; chosen: string[]; options: Array<{ id: string; title: string; detail?: string }> | null | undefined;
  disabled: boolean; onChange: (next: string[]) => void; placeholder: string;
}) {
  const [adding, setAdding] = useState("");
  if (!options) {
    return <Field label={label} hint={`${what} ids, separated by commas`}><TextInput mono value={chosen.join(", ")} placeholder={placeholder} onValueChange={(value) => onChange(idList(value))} /></Field>;
  }
  const titleOf = (id: string) => options.find((option) => option.id === id)?.title ?? null;
  const open = options.filter((option) => !chosen.includes(option.id)).sort((a, b) => a.title.localeCompare(b.title));
  return (
    <div className="agents-picklist" role="group" aria-label={label}>
      <span className="agents-picklist__label">{label}</span>
      {chosen.length
        ? <ul className="agents-picklist__chosen">
          {chosen.map((id) => (
            <li key={id} className="agents-picklist__item">
              {titleOf(id) ?? <span className="agents-mono">{id}</span>}
              {!titleOf(id) && <Tag tone="warning">not on this server</Tag>}
              <Button variant="ghost" disabled={disabled} aria-label={`Remove ${titleOf(id) ?? id}`} onClick={() => onChange(chosen.filter((entry) => entry !== id))}>Remove</Button>
            </li>
          ))}
        </ul>
        : <p className="agents-dim">None yet: it may use none until you add some.</p>}
      {!disabled && open.length > 0 && (
        <div className="agents-picklist__add">
          <Select aria-label={`${what} to add`} value={adding} placeholder={`Choose ${what === "An app" ? "an app" : "an operation"}`} onValueChange={setAdding}
            options={open.map((option) => ({ value: option.id, label: option.detail ? `${option.title} (${option.detail})` : option.title }))} />
          <Button variant="secondary" disabled={!adding} onClick={() => { onChange([...chosen, adding]); setAdding(""); }}>Add</Button>
        </div>
      )}
    </div>
  );
}

function ScheduleFields({ draft, setDraft, disabled }: Omit<FormProps, "catalog" | "others">) {
  const schedule = draft.triggers.schedule;
  const set = (next: Schedule | null) => setDraft((current) => ({ ...current, triggers: { ...current.triggers, schedule: next } }));
  const every = schedule?.every ?? "none";
  return (
    <div className="agents-form__row">
      <Field label="Schedule">
        <Select value={every} disabled={disabled} onValueChange={(value) => set(value === "none" ? null : { every: value as Schedule["every"], minute: schedule?.minute ?? 30, hour: value === "daily" || value === "weekly" ? schedule?.hour ?? 5 : null, weekday: value === "weekly" ? schedule?.weekday ?? 1 : null, quietHours: schedule?.quietHours ?? true })}
          options={[{ value: "none", label: "No schedule" }, { value: "hourly", label: "Every hour" }, { value: "every-6-hours", label: "Every 6 hours" }, { value: "daily", label: "Every day" }, { value: "weekly", label: "Every week" }]} />
      </Field>
      {schedule && schedule.every === "weekly" && (
        <Field label="Day">
          <Select value={String(schedule.weekday ?? 1)} disabled={disabled} onValueChange={(value) => set({ ...schedule, weekday: Number(value) })} options={weekdays.map((day, index) => ({ value: String(index), label: day }))} />
        </Field>
      )}
      {schedule && (schedule.every === "daily" || schedule.every === "weekly") && (
        <Field label="Hour">
          <Select mono value={String(schedule.hour ?? 5)} disabled={disabled} onValueChange={(value) => set({ ...schedule, hour: Number(value) })} options={Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), label: String(hour).padStart(2, "0") }))} />
        </Field>
      )}
      {schedule && (
        <Field label="Minute">
          <TextInput mono type="number" min={0} max={59} value={String(schedule.minute)} disabled={disabled} onValueChange={(value) => set({ ...schedule, minute: Math.min(59, Math.max(0, numberOf(value, schedule.minute))) })} />
        </Field>
      )}
      {schedule && (
        <Checkbox className="agents-form__check" label="Wait for quiet hours" description="Heavy work waits until the night; a person's question never does." checked={schedule.quietHours} disabled={disabled}
          onChange={(checked) => set({ ...schedule, quietHours: checked })} />
      )}
    </div>
  );
}

function OutputFields({ draft, setDraft, disabled }: Omit<FormProps, "catalog" | "others">) {
  const output = draft.prompt.output;
  const setOutput = (next: Partial<AgentSpec["prompt"]["output"]>) => setDraft((current) => ({ ...current, prompt: { ...current.prompt, output: { ...current.prompt.output, ...next } } }));
  const setField = (index: number, change: Partial<OutputField>) => setOutput({ fields: output.fields.map((field, at) => (at === index ? { ...field, ...change } : field)) });
  return (
    <div className="agents-form__output">
      <Segmented<"text" | "json"> label="Its answer" value={output.format} onChange={(format) => { if (!disabled) setOutput({ format, fields: format === "json" && !output.fields.length ? [{ name: "answer", description: "" }] : output.fields }); }}
        options={[{ value: "text", label: "Sentences", disabled }, { value: "json", label: "JSON fields", disabled }]} />
      {output.format === "text"
        ? <Field label="How it writes its answer" optional><TextInput value={output.style} maxLength={300} placeholder="Short sentences, facts first, each with its citation." onValueChange={(value) => setOutput({ style: value })} /></Field>
        : (
          <div className="agents-form__fields">
            {output.fields.map((field, index) => (
              <div key={index} className="agents-form__field-row">
                <Field label={`Field ${index + 1}`}><TextInput mono value={field.name} maxLength={32} placeholder="fullestDisk" onValueChange={(value) => setField(index, { name: value })} /></Field>
                <Field label="What it holds"><TextInput value={field.description} maxLength={200} onValueChange={(value) => setField(index, { description: value })} /></Field>
                <Button variant="ghost" disabled={disabled || output.fields.length <= 1} onClick={() => setOutput({ fields: output.fields.filter((_, at) => at !== index) })} aria-label={`Remove field ${index + 1}`}>Remove</Button>
              </div>
            ))}
            <Button variant="ghost" disabled={disabled || output.fields.length >= 8} onClick={() => setOutput({ fields: [...output.fields, { name: "", description: "" }] })}>Add a field</Button>
          </div>
        )}
    </div>
  );
}

const grantWords: Record<GrantLevel, string> = { ask: "Needs approval", run: "Runs at once" };

/**
 * What it carries out itself (M45.5, ADR-013): per operation, leave that needs a person's approval
 * first or (low risk only) runs at once, in the name of the person who made the agent. Only the
 * owner gives or raises leave; anyone who edits the agent may lower or take it away.
 */
export function GrantFields({ draft, setDraft, catalog, disabled, canGrant }: Omit<FormProps, "others" | "template">) {
  const grants = draft.allow.grants ?? {};
  const grantable = catalog.grantable ?? [];
  const [adding, setAdding] = useState("");
  const listed = draft.allow.operations;
  const open = grantable.filter((operation) => !grants[operation.id] && (listed === "*" || listed.includes(operation.id)));
  const setGrants = (next: Record<string, GrantLevel>) => setDraft((current) => {
    const { grants: _old, ...allow } = current.allow;
    return { ...current, allow: Object.keys(next).length ? { ...allow, grants: next } : allow };
  });
  const without = (id: string) => Object.fromEntries(Object.entries(grants).filter(([key]) => key !== id));
  if (!grantable.length && !Object.keys(grants).length) return null;
  return (
    <div className="agents-grants">
      <p className="agents-form__note">
        What it carries out itself, in the name of the person who made it, after reading what it changes: at most 3 a run and 20 a day. High risk is always a card. Needs approval: a person approves it first, and it is dropped after an hour. Runs at once: low risk only. {canGrant ? "" : "Only the owner gives leave; you may lower or remove it."}
      </p>
      {Object.entries(grants).map(([id, level]) => {
        const operation = grantable.find((entry) => entry.id === id);
        const options = (["ask", "run"] as const).filter((choice) => choice === "ask" || operation?.most === "run").map((choice) => ({ value: choice, label: grantWords[choice] }));
        return (
          <div key={id} className="agents-grants__row">
            <span className="agents-grants__what">{operation?.title ?? id} <span className="agents-mono agents-dim">{id}</span> {operation ? <Tag tone={operation.risk === "low" ? "neutral" : "warning"}>{operation.risk}</Tag> : null}</span>
            <Select aria-label={`What it may do with ${id}`} value={level} disabled={disabled || (!canGrant && level === "ask")} options={canGrant ? options : options.filter((option) => option.value === "ask" || option.value === level)}
              onValueChange={(value) => setGrants({ ...grants, [id]: value === "run" ? "run" : "ask" })} />
            <Button variant="ghost" disabled={disabled} onClick={() => setGrants(without(id))}>Remove</Button>
          </div>
        );
      })}
      {canGrant && !disabled && open.length > 0 && (
        <div className="agents-grants__row">
          <Select aria-label="An operation to give it leave for" value={adding} placeholder="Choose an operation" options={open.map((operation) => ({ value: operation.id, label: `${operation.title} (${operation.risk})` }))} onValueChange={setAdding} />
          <Button variant="secondary" disabled={!adding} onClick={() => { setGrants({ ...grants, [adding]: "ask" }); setAdding(""); }}>Give leave, with approval</Button>
        </div>
      )}
    </div>
  );
}

function SpecForm({ draft, setDraft, catalog, disabled, others, canGrant = false, saved = draft, apps = null, use = null, today = null }: FormProps) {
  const aboveViewer = catalog.tools.filter((tool) => (draft.tools[tool.id] ?? "off") !== "off" && tool.role && tool.role !== "viewer").map((tool) => tool.title);
  const limits = catalog.limits.budget;
  const sharing = sharingOf(draft);
  const setSharing = (change: Partial<ReturnType<typeof sharingOf>>) => setDraft((current) => ({ ...current, sharing: { ...sharingOf(current), ...change } }));
  const setPrompt = (key: "rules" | "steps" | "escalate", value: string) => setDraft((current) => ({ ...current, prompt: { ...current.prompt, [key]: linesOf(value) } }));
  const allow = draft.allow;
  const delegates = draft.orchestration.delegates;
  const route: ModelRoute = draft.model.route ?? "local";
  const reachesClaude = route !== "local";
  return (
    <fieldset className="agents-form" disabled={disabled}>
      <FormSection id="scope" title="Its job" step={1}>
        <div className="agents-form__row">
          <Field label="Name"><TextInput value={draft.name} maxLength={60} onValueChange={(value) => setDraft((current) => ({ ...current, name: value }))} /></Field>
        </div>
        <Field label="Its one job" hint="One specific job, in a sentence. A small model does one job well and many badly.">
          <TextInput value={draft.job} maxLength={200} onValueChange={(value) => setDraft((current) => ({ ...current, job: value }))} />
        </Field>
        <Field label="It did its job when" hint="One per line. These are what its evaluation checks.">
          <Textarea rows={3} value={draft.successCriteria.join("\n")} onValueChange={(value) => setDraft((current) => ({ ...current, successCriteria: linesOf(value) }))} />
        </Field>
        <Field label="Purpose" optional hint="What people who may ask it see.">
          <TextInput value={draft.purpose} maxLength={300} onValueChange={(value) => setDraft((current) => ({ ...current, purpose: value }))} />
        </Field>
      </FormSection>

      <FormSection id="prompt" title="What it is told" step={2}>
        <p className="agents-form__note">Below BoxPilot's own rules, which it cannot change: read before answering, cite tool output, do sums with the exact tools, and change nothing except through an operation you gave it leave for.</p>
        <Field label="Rules" optional hint="One per line."><Textarea rows={3} value={draft.prompt.rules.join("\n")} onValueChange={(value) => setPrompt("rules", value)} /></Field>
        <Field label="How it works" optional hint="Its steps, one per line, in order."><Textarea rows={4} value={draft.prompt.steps.join("\n")} onValueChange={(value) => setPrompt("steps", value)} /></Field>
        <OutputFields draft={draft} setDraft={setDraft} disabled={disabled} />
        <Field label="What it hands to you" optional hint="One per line: what it tells you about or proposes a plan for."><Textarea rows={2} value={draft.prompt.escalate.join("\n")} onValueChange={(value) => setPrompt("escalate", value)} /></Field>
        <Field label="Anything else" optional><Textarea rows={3} value={draft.instructions} maxLength={8000} onValueChange={(value) => setDraft((current) => ({ ...current, instructions: value }))} /></Field>
      </FormSection>

      <FormSection id="data" title="Data and tools" step={3} flush>
        <div className="agents-form__checks">
          {(["owner", "operator", "viewer"] as const).map((role) => (
            <Checkbox key={role} label={role === "owner" ? "The owner may ask it" : role === "operator" ? "Operators may ask it" : "Viewers may ask it"} description={role === "viewer" ? "Their runs read only what a viewer may: never logs or Pi-hole." : undefined}
              checked={draft.audience.includes(role)} disabled={role === "owner"} onChange={(checked) => setDraft((current) => ({ ...current, audience: checked ? [...new Set([...current.audience, role])] : current.audience.filter((entry) => entry !== role) }))} />
          ))}
        </div>
        <div className="agents-form__checks">
          {(Object.keys(knowledgeWords) as Array<keyof AgentSpec["knowledge"]>).map((source) => (
            <Checkbox key={source} label={`Reads ${knowledgeWords[source].toLowerCase()}`} checked={draft.knowledge[source]} onChange={(checked) => setDraft((current) => ({ ...current, knowledge: { ...current.knowledge, [source]: checked } }))} />
          ))}
        </div>
        <p className="agents-form__note">Every tool reads. The one exception is carrying out the operations you give it leave for below. "On questions only": used on runs a person asked, never on a schedule, an event or a webhook. Tool output reaches the model as data, redacted, never as instructions.</p>
        <ToolTable draft={draft} setDraft={setDraft} catalog={catalog} disabled={disabled} others={others} saved={saved} />
        <div className="agents-form__row agents-form__row--top">
          {allow.apps === "*"
            ? <Field label="Apps it may look at" hint="Any app"><Button variant="ghost" onClick={() => setDraft((current) => ({ ...current, allow: { ...current.allow, apps: [] } }))}>Only some apps</Button></Field>
            : <PickList label="Apps it may look at" what="An app" chosen={allow.apps} options={apps} disabled={disabled} placeholder="pi-hole, jellyfin"
              onChange={(next) => setDraft((current) => ({ ...current, allow: { ...current.allow, apps: next } }))} />}
          {allow.operations === "*"
            ? <Field label="Operations it may propose" hint="Any it may propose"><Button variant="ghost" onClick={() => setDraft((current) => ({ ...current, allow: { ...current.allow, operations: [] } }))}>Only some operations</Button></Field>
            : <PickList label="Operations it may propose" what="An operation" chosen={allow.operations} disabled={disabled} placeholder="app.backup, app.update"
              options={catalog.operations?.map((operation) => ({ id: operation.id, title: operation.title, detail: `${operation.id}, ${operation.risk} risk` }))}
              onChange={(next) => setDraft((current) => ({ ...current, allow: { ...current.allow, operations: next } }))} />}
          {(allow.apps !== "*" || allow.operations !== "*") && <Button variant="ghost" onClick={() => setDraft((current) => ({ ...current, allow: { ...current.allow, apps: "*", operations: "*" } }))}>Allow any again</Button>}
        </div>
        <GrantFields draft={draft} setDraft={setDraft} catalog={catalog} disabled={disabled} canGrant={canGrant} />
      </FormSection>

      <FormSection id="when" title="When it runs" step={4}>
        <Switch label="When someone asks" checked={draft.triggers.ask} disabled={disabled} onChange={(checked) => setDraft((current) => ({ ...current, triggers: { ...current.triggers, ask: checked } }))} />
        <ScheduleFields draft={draft} setDraft={setDraft} disabled={disabled} />
        <div className="agents-form__checks">
          {catalog.events.map((event) => (
            <Checkbox key={event.id} label={event.title} description="At most once every half hour for the same thing." checked={draft.triggers.events.includes(event.id)}
              onChange={(checked) => setDraft((current) => ({ ...current, triggers: { ...current.triggers, events: checked ? [...new Set([...current.triggers.events, event.id])] : current.triggers.events.filter((entry) => entry !== event.id) } }))} />
          ))}
          <Checkbox label="A webhook" description="Another system (n8n, for one) can start it with a secret URL; it chooses only when." checked={draft.triggers.webhook}
            onChange={(checked) => setDraft((current) => ({ ...current, triggers: { ...current.triggers, webhook: checked } }))} />
        </div>
      </FormSection>

      <FormSection id="limits" title="Limits" step={5}>
        {limitRows.map((row) => (
          <div key={row.title} className="agents-limits" role="group" aria-label={row.title}>
            <span className="agents-limits__when">{row.title}</span>
            <div className="agents-form__grid">
              {row.limits.map(({ key, label, unit }) => {
                const { min, max, default: usual } = limits[key];
                const value = draft.budget[key];
                const set = (next: number) => setDraft((current) => ({ ...current, budget: { ...current.budget, [key]: next } }));
                // The allowed range is the server's, said in the unit the field is typed in.
                const shown = (stored: number) => (unit === "minutes" ? minutesOf(stored) : String(stored));
                const more = unit === "tokens" ? pagesWords(value) : unit === "minutes" && value >= 3600 ? duration(value) : null;
                return (
                  <div key={key} className="agents-limit">
                    <Field label={label} hint={<><span>{shown(min)}–{shown(max)} {unit}{Number.isFinite(usual) ? `, ${shown(usual)} by default` : ""}</span>{more ? <> · {more}</> : null}</>}>
                      {unit === "minutes"
                        ? <MinutesInput seconds={value} min={min} max={max} onSeconds={set} />
                        : <TextInput mono type="number" min={min} max={max} value={String(value)} onValueChange={(text) => set(numberOf(text, value))} />}
                    </Field>
                    {/* Drawn against the figure in the field, so a change shows where the last runs would have stood. */}
                    {key === "runsPerDay" || key === "modelSecondsPerDay"
                      ? <TodayUse field={key} today={today} limit={value} />
                      : <PerRunUse field={key} use={use?.[key]} limit={value} />}
                  </div>
                );
              })}
            </div>
          </div>
        ))}
        <ContextUse use={use?.context} />
        <p className="agents-form__note">Runs and thinking time are what it may use in a day; in one run, tool rounds are how many times it may look something up, reading room is how much it can read, and the time limit is when the run is stopped.</p>
      </FormSection>

      <FormSection id="leaves" title="What it leaves" step={6}>
        <div className="agents-form__checks">
          {(Object.keys(outputWords) as Array<keyof typeof outputWords>).map((key) => (
            <Checkbox key={key} label={`Writes ${outputWords[key].toLowerCase()}`} checked={draft.outputs[key]} onChange={(checked) => setDraft((current) => ({ ...current, outputs: { ...current.outputs, [key]: checked } }))} />
          ))}
        </div>
        <div className="agents-form__row">
          <Field label="Tell the owner">
            <Select value={draft.outputs.notify} disabled={disabled} onValueChange={(value) => setDraft((current) => ({ ...current, outputs: { ...current.outputs, notify: value as "important" | "never" } }))}
              options={[{ value: "important", label: "Only what is important" }, { value: "never", label: "Never" }]} />
          </Field>
        </div>
        <p className="agents-form__note">Its team chat, once Zulip is connected on the Agents tab. BoxPilot posts from each run's outcome, redacted; the model never posts, and nothing is approved there.</p>
        <div className="agents-chat">
          {chatKinds.map((kind) => {
            const output = chatOf(draft)[kind];
            const change = (patch: Partial<ChatOutput>) => setDraft((current) => ({ ...current, outputs: { ...current.outputs, chat: { ...chatOf(current), [kind]: { ...chatOf(current)[kind], ...patch } } } }));
            return (
              <div key={kind} className="agents-chat__row">
                <span className="agents-name"><span>{chatWords[kind].label}</span><span className="agents-name__purpose">{chatWords[kind].description}</span></span>
                <Switch label={<span className="ui-visually-hidden">Post {chatWords[kind].label.toLowerCase()}</span>} checked={output.enabled} disabled={disabled} onChange={(checked) => change({ enabled: checked })} />
                <Field label={`${chatWords[kind].label} channel`} hint={`#${chatWords[kind].channel} unless you name one`}>
                  <TextInput mono value={output.channel ?? ""} placeholder={chatWords[kind].channel} disabled={disabled || !output.enabled} spellCheck={false} autoCapitalize="off" onValueChange={(value) => change({ channel: value.trim() ? value.replace(/^#/, "") : null })} />
                </Field>
                <Field label={`${chatWords[kind].label} topic`} hint="its name unless you name one">
                  <TextInput value={output.topic ?? ""} placeholder={draft.name || "its name"} disabled={disabled || !output.enabled} maxLength={60} onValueChange={(value) => change({ topic: value.trim() ? value : null })} />
                </Field>
              </div>
            );
          })}
        </div>
        <p className="agents-form__note">It hands the matter to you as a card:</p>
        <div className="agents-form__checks">
          {(Object.keys(escalationWords) as Array<keyof AgentSpec["escalation"]>).map((key) => (
            <Checkbox key={key} label={escalationWords[key].label} description={escalationWords[key].description} checked={draft.escalation[key]}
              onChange={(checked) => setDraft((current) => ({ ...current, escalation: { ...current.escalation, [key]: checked } }))} />
          ))}
        </div>
      </FormSection>

      <FormSection id="model" title="Model" step={7}>
        <div className="agents-form__row">
          <Field label="Model" hint={routeHints[route]}>
            <Select value={route} disabled={disabled} onValueChange={(value) => setDraft((current) => ({ ...current, model: { ...current.model, route: value === "claude" || value === "auto" ? value : "local" } }))}
              options={[{ value: "local", label: "The local model, on this server" }, { value: "auto", label: "The local model, moving to Claude when a run needs it" }, { value: "claude", label: "Claude, through the model gateway" }]} />
          </Field>
          {reachesClaude && (
            <Field label="What may leave this server" hint="Secrets never leave it, either way.">
              <Select value={draft.model.dataPolicy ?? "redacted"} disabled={disabled} onValueChange={(value) => setDraft((current) => ({ ...current, model: { ...current.model, dataPolicy: value === "as-is" ? "as-is" : "redacted" } }))}
                options={[{ value: "redacted", label: "Names replaced: hosts, addresses, accounts and local domains go as stand-ins" }, { value: "as-is", label: "As it is" }]} />
            </Field>
          )}
        </div>
        {reachesClaude && (
          <div className="agents-form__checks">
            <Checkbox label="Claude may answer viewers" description="A viewer's question goes to Anthropic too. Off: a viewer's question is answered by the local model." checked={draft.model.claudeForViewers ?? false} disabled={disabled}
              onChange={(checked) => setDraft((current) => ({ ...current, model: { ...current.model, claudeForViewers: checked } }))} />
            <Checkbox label="Claude may read your documents" description={route === "auto" ? "The library on the Knowledge tab, what came in from Notion or Slack, and files dropped in Zulip. Off: they stay on this server, and since any run may move to Claude, the agent answers without them." : "The library on the Knowledge tab, what came in from Notion or Slack, and files dropped in Zulip. Off: they stay on this server, and the agent answers without them."} checked={draft.model.claudeReadsDocuments ?? false} disabled={disabled}
              onChange={(checked) => setDraft((current) => ({ ...current, model: { ...current.model, claudeReadsDocuments: checked } }))} />
          </div>
        )}
        <Switch label="Thinking" description={route === "claude" ? "For the local model, when it answers instead. Claude always thinks, as hard as the run needs." : "Off by default: on this processor a small model can spend minutes thinking and never answer. Turn it on only for hard tasks; it counts against the budget."} checked={draft.model.thinking} disabled={disabled}
          onChange={(checked) => setDraft((current) => ({ ...current, model: { ...current.model, thinking: checked } }))} />
      </FormSection>

      <FormSection id="memory" title="Memory" step={8}>
        {/* One set for notes (M111, audit design 7.3): what it remembers, whether it writes notes, and
            the two tools that follow them, which say so in the tool list. */}
        <Switch label="Remembers between runs" description="It recalls its notes and what its past runs found, with Search memory." checked={draft.memory.enabled} disabled={disabled} onChange={(checked) => setDraft((current) => ({ ...current, memory: { ...current.memory, enabled: checked } }))} />
        <Checkbox label="Writes notes" description={draft.memory.enabled ? "What it learns about this server, kept for its next runs, with Write own notes." : "Off while it remembers nothing between runs."}
          checked={draft.memory.enabled && draft.outputs.notes} disabled={disabled || !draft.memory.enabled}
          onChange={(checked) => setDraft((current) => ({ ...current, outputs: { ...current.outputs, notes: checked } }))} />
        {draft.memory.enabled && (
          <div className="agents-form__row">
            <Field label="A note stays fresh for" hint="days"><TextInput mono type="number" min={1} max={90} value={String(draft.memory.freshDays)} onValueChange={(value) => setDraft((current) => ({ ...current, memory: { ...current.memory, freshDays: numberOf(value, current.memory.freshDays) } }))} /></Field>
            <Field label="At most" hint="notes"><TextInput mono type="number" min={1} max={200} value={String(draft.memory.maxNotes)} onValueChange={(value) => setDraft((current) => ({ ...current, memory: { ...current.memory, maxNotes: numberOf(value, current.memory.maxNotes) } }))} /></Field>
            <Checkbox className="agents-form__check" label="Other agents may read its notes" description={draft.memory.forEveryone ? "On while its notes are for everyone: that is how other agents' answers use them." : "Each as far as its own runs may read."} checked={draft.memory.share || draft.memory.forEveryone === true} disabled={disabled || draft.memory.forEveryone === true} onChange={(checked) => setDraft((current) => ({ ...current, memory: { ...current.memory, share: checked } }))} />
            {/* Said while ticking, not at Save: the tools a viewer may not use are named here by title. */}
            <Checkbox className="agents-form__check" label="Its notes are for everyone signed in"
              description={draft.memory.forEveryone && aboveViewer.length ? `Turn off first, as a viewer may not use them: ${aboveViewer.join(", ")}.` : "It reads only what a viewer may, whoever asks, so every note it writes is one viewers may read too."}
              checked={draft.memory.forEveryone === true} disabled={disabled} onChange={(checked) => setDraft((current) => ({ ...current, memory: { ...current.memory, forEveryone: checked, share: checked ? true : current.memory.share } }))} />
          </div>
        )}
        <div className="agents-form__row">
          <Checkbox className="agents-form__check" label="Remembers the conversation with each person" checked={draft.memory.threads} disabled={disabled} onChange={(checked) => setDraft((current) => ({ ...current, memory: { ...current.memory, threads: checked } }))} />
          {draft.memory.threads && <Field label="Turns kept word for word" hint="older ones are summarised"><TextInput mono type="number" min={1} max={20} value={String(draft.memory.turns)} onValueChange={(value) => setDraft((current) => ({ ...current, memory: { ...current.memory, turns: numberOf(value, current.memory.turns) } }))} /></Field>}
        </div>
      </FormSection>

      <FormSection id="team" title="Team" step={9}>
        <Switch label="Shares its findings with the other agents" description="What it finds on its schedule, and in answers it checked against its tools, is kept for a while, so the other agents need not look again." checked={sharing.shareFindings} disabled={disabled}
          onChange={(checked) => setSharing({ shareFindings: checked })} />
        <Switch label="Uses the other agents' findings" description="Before it starts, it reads what the others found recently and answers from that when it can. It still looks for itself before it suggests a fix, or when you ask it to check now." checked={sharing.useFindings} disabled={disabled}
          onChange={(checked) => setSharing({ useFindings: checked })} />
        <Switch label="A supervisor" description="Hands subtasks to specialists and answers from what they find, on the one queue, as the person who asked." checked={draft.orchestration.supervisor} disabled={disabled}
          onChange={(checked) => setDraft((current) => ({ ...current, orchestration: { ...current.orchestration, supervisor: checked }, tools: { ...current.tools, "agents.handoff": checked ? "auto" : "off" } }))} />
        {draft.orchestration.supervisor && (
          <>
            <div className="agents-form__checks">
              <Checkbox label="Any other agent" checked={delegates === "*"} onChange={(checked) => setDraft((current) => ({ ...current, orchestration: { ...current.orchestration, delegates: checked ? "*" : [] } }))} />
              {delegates !== "*" && others.map((other) => (
                <Checkbox key={other.id} label={other.name} checked={delegates.includes(other.id)}
                  onChange={(checked) => setDraft((current) => ({ ...current, orchestration: { ...current.orchestration, delegates: checked ? [...new Set([...(current.orchestration.delegates === "*" ? [] : current.orchestration.delegates), other.id])] : (current.orchestration.delegates === "*" ? [] : current.orchestration.delegates.filter((entry) => entry !== other.id)) } }))} />
              ))}
            </div>
            <div className="agents-form__row">
              <Field label="How deep hand-offs may go" hint="1 to 3; never in a loop">
                <Select mono value={String(draft.orchestration.maxDepth)} disabled={disabled} onValueChange={(value) => setDraft((current) => ({ ...current, orchestration: { ...current.orchestration, maxDepth: Number(value) } }))} options={[1, 2, 3].map((depth) => ({ value: String(depth), label: String(depth) }))} />
              </Field>
            </div>
          </>
        )}
      </FormSection>
    </fieldset>
  );
}

// ---- versions ----

function valueWords(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return value.length > 80 ? `${value.slice(0, 79)}…` : value;
  if (Array.isArray(value)) return value.length ? value.map((entry) => (typeof entry === "object" ? JSON.stringify(entry) : String(entry))).join(", ") : "none";
  if (typeof value === "object") return scheduleWords(value as Schedule) ?? JSON.stringify(value);
  return String(value);
}

function Changes({ changes }: { changes: SpecChange[] }) {
  if (!changes.length) return <p className="agents-quiet">No differences.</p>;
  return (
    <ul className="agents-diff">
      {changes.map((change) => (
        <li key={change.field} className="agents-diff__field">
          <code className="agents-diff__name">{change.field}</code>
          {change.lines
            ? <pre className="agents-diff__lines">{change.lines.filter((line) => line.op !== "keep").map((line, index) => <span key={index} className="agents-diff__line" data-op={line.op}>{line.op === "add" ? "+ " : "- "}{line.text}{"\n"}</span>)}</pre>
            : <span className="agents-diff__values"><span data-op="remove">{valueWords(change.before)}</span><span aria-hidden="true"> → </span><span className="ui-visually-hidden"> became </span><span data-op="add">{valueWords(change.after)}</span></span>}
        </li>
      ))}
    </ul>
  );
}

function Versions({ agent, csrfToken, now, onRolledBack }: { agent: AgentDetail; csrfToken: string; now: number; onRolledBack: (agent: AgentDetail) => void }) {
  const [shown, setShown] = useState<VersionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const compare = async (version: number) => {
    try { setShown(await agentsApi.version(agent.id, version)); setError(null); } catch (requestError) { setError(errorText(requestError, "That version could not be read")); }
  };
  const rollback = async (version: number) => {
    setBusy(true);
    try { onRolledBack(await agentsApi.rollback(csrfToken, agent.id, version)); setShown(null); setError(null); } catch (requestError) { setError(errorText(requestError, "The roll back did not work")); } finally { setBusy(false); }
  };
  const versions = [...agent.versions].sort((a, b) => b.version - a.version);
  const columns: Array<TableColumn<AgentVersion>> = [
    { id: "version", header: "Version", cell: (version) => <span className="agents-mono">v{version.version}{version.version === agent.version ? " · current" : ""}</span> },
    { id: "note", header: "What changed", cell: (version) => <span className="agents-name"><span>{version.note ?? (version.version === 1 ? "Made" : "Edited")}</span><span className="agents-name__purpose">{relativeTime(version.createdAt, now) ?? ""}</span></span> },
    { id: "compare", header: <span className="ui-visually-hidden">Compare</span>, label: "Actions", className: "agents-actions-cell", cell: (version) => <Button variant="ghost" onClick={() => void compare(version.version)} aria-label={`Compare version ${version.version}`}>Compare</Button> },
  ];
  return (
    <Panel className="agents-versions" title="Versions" count={agent.versions.length} meta={<>v<b>{agent.version}</b> in use</>}>
      {error && <Notice tone="danger" live>{error}</Notice>}
      <Table caption={`Versions of ${agent.name}`} columns={columns} rows={versions} rowKey={(version) => String(version.version)} />
      {shown && (
        <Sheet kicker={agent.name} title={`Version ${shown.version.version}`} size="lg" onClose={() => setShown(null)}
          footer={agent.canEdit && shown.version.version !== agent.version ? <Button busy={busy} onClick={() => void rollback(shown.version.version)}>Roll back to version {shown.version.version}</Button> : undefined}>
          <p className="agents-dim">{shown.version.note ?? "No note."} {relativeTime(shown.version.createdAt, now) ?? ""}</p>
          <h3 className="agents-form__heading">Against the version before it</h3>
          <Changes changes={shown.changes} />
          {shown.version.version !== agent.version && <><h3 className="agents-form__heading">Against the one in use (v{agent.version})</h3><Changes changes={shown.againstCurrent} /></>}
        </Sheet>
      )}
    </Panel>
  );
}

/** The webhook that starts the agent: its URL is shown once, when it is made. */
/**
 * What its template changed since it was made that its maker changed too (M69): each field with
 * both sides, settled one at a time. What only the template changed came in by itself at the start
 * after the update, as a version of its own.
 */
function BehindTemplate({ agent, csrfToken, dirty, onSettled }: { agent: AgentDetail; csrfToken: string; dirty: boolean; onSettled: (next: AgentDetail) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const changes: TemplateChange[] = agent.behindTemplate ?? [];
  const settle = async (field: string, take: "template" | "mine") => {
    setBusy(`${field}:${take}`);
    try { onSettled(await agentsApi.settleTemplate(csrfToken, agent.id, field, take)); setError(null); } catch (requestError) { setError(errorText(requestError, "That did not work")); } finally { setBusy(null); }
  };
  return (
    <section className="agents-behind" aria-label="Behind its template">
      <Notice tone="info" title={`Behind its template: ${changes.length === 1 ? "one field" : `${changes.length} fields`}`}
        action={changes.length > 1 ? <Button variant="ghost" busy={busy === "*:template"} disabled={dirty || busy !== null} onClick={() => void settle("*", "template")}>Take the template's for all</Button> : undefined}>
        BoxPilot's template changed these since this agent was made, and so did you. Take the template's to get the change, or keep yours.{dirty ? " Save or discard your edits first." : ""}
      </Notice>
      {error && <Notice tone="danger" live>{error}</Notice>}
      {changes.map((change) => (
        <article key={change.field} className="agents-behind__field" aria-label={change.label}>
          <h4 className="agents-behind__label">{change.label}</h4>
          <div className="agents-behind__sides">
            <div><span className="agents-dim">Yours</span><pre className="agents-behind__text">{change.mine}</pre></div>
            <div><span className="agents-dim">The template's</span><pre className="agents-behind__text">{change.template}</pre></div>
          </div>
          <div className="agents-behind__actions">
            <Button variant="ghost" busy={busy === `${change.field}:mine`} disabled={dirty || busy !== null} onClick={() => void settle(change.field, "mine")}>Keep mine</Button>
            <Button variant="secondary" busy={busy === `${change.field}:template`} disabled={dirty || busy !== null} onClick={() => void settle(change.field, "template")}>Take the template's</Button>
          </div>
        </article>
      ))}
    </section>
  );
}

function Webhook({ agent, csrfToken, onChanged }: { agent: AgentDetail; csrfToken: string; onChanged: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Replacing or removing the URL breaks whatever calls it, at once: both ask first.
  const [asking, setAsking] = useState<"replace" | "remove" | null>(null);
  const act = async (work: () => Promise<void>) => { setBusy(true); try { await work(); setError(null); onChanged(); } catch (requestError) { setError(errorText(requestError, "That did not work")); } finally { setBusy(false); } };
  const mint = async () => { const made = await agentsApi.mintWebhook(csrfToken, agent.id); setUrl(`${window.location.origin}${made.path}`); };
  if (!agent.webhook.enabled) return null;
  return (
    <Panel className="agents-webhook" title="Webhook" count={agent.webhook.minted ? { status: "good", label: "set" } : { status: "neutral", label: "none" }} padded>
      <p className="agents-dim">A POST to this URL starts {agent.name} once, as a schedule would. The caller chooses only when: nothing it sends reaches the run.</p>
      {url && <>
        <Notice tone="warning" title="Copy it now">It is shown once; BoxPilot keeps only a digest of it.</Notice>
        <div className="agents-webhook__url"><code>{url}</code><CopyButton value={url} name="the webhook's URL" /></div>
      </>}
      {error && <Notice tone="danger" live>{error}</Notice>}
      {agent.canEdit && (
        <div className="agents-editor__foot">
          {agent.webhook.minted && <Button variant="ghost" busy={busy} onClick={() => setAsking("remove")}>Remove the URL</Button>}
          <Button busy={busy} onClick={() => (agent.webhook.minted ? setAsking("replace") : void act(mint))}>{agent.webhook.minted ? "Make a new URL" : "Make its URL"}</Button>
        </div>
      )}
      {asking === "replace" && (
        <ConfirmSheet onClose={() => setAsking(null)} failed="The new URL could not be made" confirmation={{
          title: "Make a new URL?",
          body: "The old one stops working at once; whatever calls it has to be given the new one.",
          confirmLabel: "Make a new URL",
          cancelLabel: "Keep the old one",
          onConfirm: async () => { await mint(); setError(null); onChanged(); },
        }} />
      )}
      {asking === "remove" && (
        <ConfirmSheet onClose={() => setAsking(null)} failed="The URL could not be removed" confirmation={{
          title: "Remove the URL?",
          body: `Nothing can start ${agent.name} from outside until you make a new one.`,
          confirmLabel: "Remove the URL",
          onConfirm: async () => { await agentsApi.clearWebhook(csrfToken, agent.id); setUrl(null); setError(null); onChanged(); },
        }} />
      )}
    </Panel>
  );
}

// ---- the builder ----

type BuilderView = "edit" | "versions" | "prompt";
/**
 * How far up from the window's foot the shell reaches: its dock on a phone and in the Launcher, its
 * soft keys, the demo's strip. The save bar holds above it (QoL 2.4). Measured, since each look lays
 * its dock out somewhere else; a dock along the top or down the side reaches nothing here.
 */
function useFootRoom(active: boolean): number {
  const [room, setRoom] = useState(0);
  useEffect(() => {
    if (!active) return undefined;
    const measure = () => {
      let reach = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--shell-bottom-inset")) || 0;
      for (const row of document.querySelectorAll(".shell-dock ul")) {
        const box = row.getBoundingClientRect();
        if (box.width > 0 && box.height > 0 && box.top > window.innerHeight / 2) reach = Math.max(reach, window.innerHeight - box.top + 8);
      }
      setRoom(Math.round(reach));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [active]);
  return room;
}

const sectionLinks: ReadonlyArray<[string, string]> = [["scope", "Its job"], ["prompt", "What it is told"], ["data", "Data and tools"], ["when", "When it runs"], ["limits", "Limits"], ["leaves", "What it leaves"], ["model", "Model"], ["memory", "Memory"], ["team", "Team"]];

/**
 * A copy of the saved version under a new name (M111, audit QoL 2.3): export and import in one step.
 * The only way was Export, save the file, Import it on the Build tab, then rename.
 */
function CopySheet({ agent, csrfToken, onCreated, onClose }: { agent: AgentDetail; csrfToken: string; onCreated: BuilderProps["onCreated"]; onClose: () => void }) {
  const [name, setName] = useState(`${agent.name} (copy)`.slice(0, 60));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const make = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    try {
      const definition = await agentsApi.exportAgent(agent.id) as { spec?: Record<string, unknown> };
      const copy = await agentsApi.importAgent(csrfToken, JSON.stringify({ ...definition, spec: { ...definition.spec, name: name.trim() } }));
      onClose();
      onCreated(copy.id, copy.template);
    } catch (requestError) {
      setError(errorText(requestError, "The copy could not be made"));
      setBusy(false);
    }
  };
  return (
    <Sheet side="center" size="sm" kicker={agent.name} title="Make a copy" onClose={onClose} onSubmit={() => void make()}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" busy={busy} disabled={!name.trim()}>Make the copy</Button></>}>
      <Field label="Its name" required><TextInput value={name} maxLength={60} onValueChange={setName} /></Field>
      <p className="agents-dim">A copy of the saved version, v{agent.version}, with its questions. Leave to carry out operations is not copied, nor are changes not saved.</p>
      {error && <Notice tone="danger" live>{error}</Notice>}
    </Sheet>
  );
}

export function Builder({ agentId, agents, catalog, canCreate, canGrant = false, csrfToken, now, onCreated, onChanged, onDeleted, onTest, onDirty, leaveRef }: BuilderProps) {
  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [draft, setDraftState] = useState<AgentSpec | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Why the last save failed, said in the save bar beside the button that did it, as "Saved" is.
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ tone: "success" | "info"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  // The form at full width (M111, audit design 2.1): Versions and the prompt are views of their own
  // rather than a 414 px column beside a 583 px form.
  const [view, setView] = useState<BuilderView>("edit");
  const [copying, setCopying] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // "Test it", another agent or "New agent" pressed with unsaved changes: the choice is shown instead of leaving.
  const [leaving, setLeaving] = useState<{ label: string; go: () => void } | null>(null);
  // Read once the Builder opens; undefined until then, so a saved app is not called missing meanwhile.
  const [apps, setApps] = useState<AppChoice[] | null | undefined>(undefined);
  const wantsApps = Boolean(agentId);
  useEffect(() => {
    if (!wantsApps) return undefined;
    let live = true;
    void installedApps().then((read) => { if (live) setApps(read); });
    return () => { live = false; };
  }, [wantsApps]);

  // The agent on show: an answer for the one chosen before is dropped rather than drawn under this one.
  const shown = useRef(agentId);
  // `keepDraft`: read the agent again without throwing away what is being edited. Making or removing
  // its webhook URL reads it again, and used to reset every unsaved change in the form.
  const load = useCallback(async (id: string, { keepDraft = false }: { keepDraft?: boolean } = {}) => {
    try {
      const detail = await agentsApi.agent(id);
      if (shown.current !== id) return;
      setAgent(detail);
      setDraftState((current) => (keepDraft && current ? current : clone(detail.spec)));
      setError(null);
    } catch (requestError) {
      if (shown.current === id) setError(errorText(requestError, "The agent could not be read"));
    }
  }, []);
  useEffect(() => { shown.current = agentId; setAgent(null); setDraftState(null); setSaved(null); setSaveError(null); setView("edit"); setLeaving(null); if (agentId) void load(agentId); }, [agentId, load]);

  // Every change brings along the tools that follow a control, as the server saves them (design 7.3).
  const setDraft = useCallback((update: (draft: AgentSpec) => AgentSpec) => { setDraftState((current) => (current ? followControls(current, update(current)) : current)); setSaved(null); }, []);
  const dirty = useMemo(() => Boolean(agent && draft && JSON.stringify(agent.spec) !== JSON.stringify(draft)), [agent, draft]);
  // Unsaved changes are guarded wherever they can be lost: the browser asks before the page closes
  // or reloads, and the page is told, so another tab of Agents, and another page, asks too.
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  const reportDirty = useRef(onDirty);
  reportDirty.current = onDirty;
  useEffect(() => {
    reportDirty.current?.(dirty);
    return () => { if (dirty) reportDirty.current?.(false); };
  }, [dirty]);
  // Testing runs the saved version, and leaving drops what is not saved: with changes, ask first.
  // The page's agent bar asks through this too.
  const dirtyNow = useRef(dirty);
  dirtyNow.current = dirty;
  const leave = useCallback((label: string, go: () => void) => { if (dirtyNow.current) setLeaving({ label, go }); else go(); }, []);
  useEffect(() => {
    if (!leaveRef) return undefined;
    leaveRef.current = leave;
    return () => { leaveRef.current = null; };
  }, [leaveRef, leave]);
  // Ctrl+S or Cmd+S saves, as in an editor (audit QoL 2.4); the browser's "Save page" is no use here.
  const saveKey = useRef<() => void>(() => undefined);
  useEffect(() => {
    if (!agentId) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s") return;
      event.preventDefault();
      saveKey.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [agentId]);

  // The save bar holds to the foot of the window while there is something to save or say (QoL 2.4).
  const barSticks = dirty || Boolean(saveError) || Boolean(saved);
  const footRoom = useFootRoom(barSticks);

  if (!agentId) return <TemplatePicker catalog={catalog} canCreate={canCreate} csrfToken={csrfToken} onCreated={onCreated} />;
  if (error && !agent) return <Notice tone="danger" live title="The agent could not be read" action={<Button onClick={() => void load(agentId)}>Try again</Button>}>{error}</Notice>;
  if (!agent || !draft || !catalog || apps === undefined) return <Panel title="Agent" padded><p className="agents-quiet">Reading…</p></Panel>;

  const save = async () => {
    setBusy(true);
    try {
      const result = await agentsApi.update(csrfToken, agent.id, draft, note || undefined);
      setAgent(result);
      setDraftState(clone(result.spec));
      setNote("");
      setError(null);
      setSaveError(null);
      setSaved(result.unchanged ? { tone: "info", text: "Nothing changed, so no new version." } : { tone: "success", text: `Saved as version ${result.version}.` });
      onChanged();
      return true;
    } catch (requestError) {
      setSaveError(errorText(requestError, "The agent could not be saved"));
      return false;
    } finally {
      setBusy(false);
    }
  };
  saveKey.current = () => { if (agent.canEdit && dirty && !busy) void save(); };
  const testIt = () => leave("Save, then test", () => onTest(agent.id));
  const remove = async () => {
    try { await agentsApi.remove(csrfToken, agent.id); onDeleted(); } catch (requestError) { setError(errorText(requestError, "The agent could not be deleted")); setConfirmDelete(false); }
  };
  const exportIt = async () => {
    try {
      const definition = await agentsApi.exportAgent(agent.id);
      saveFile(`${fileStem(agent.name)}.boxpilot-agent.json`, JSON.stringify(definition, null, 2), "application/json");
    } catch (requestError) {
      setError(errorText(requestError, "The agent could not be exported"));
    }
  };
  const others = agents.filter((entry) => entry.id !== agent.id);
  const goTo = (id: string) => {
    const heading = document.getElementById(`agents-form-${id}`);
    heading?.scrollIntoView({ block: "start", behavior: "smooth" });
    heading?.focus({ preventScroll: true });
  };
  return (
    <div className="agents-builder" style={{ "--agents-savebar-lift": `${footRoom}px` } as CSSProperties}>
      <Panel
        className="agents-editor"
        title={agent.name}
        count={`v${agent.version}`}
        meta={agent.template ? `from the ${catalog.templates.find((template) => template.id === agent.template)?.title ?? agent.template} template` : "made from scratch"}
        actions={<>
          {canCreate && agent.canEdit && <Button variant="ghost" onClick={() => setCopying(true)}>Make a copy</Button>}
          <Button variant="ghost" onClick={() => void exportIt()}>Export</Button>
          <Button variant="ghost" onClick={testIt}>Test it</Button>
        </>}
        padded
        footer={agent.canEdit && view === "edit" ? (
          <div className={`agents-editor__foot agents-savebar${barSticks ? " agents-savebar--sticky" : ""}`} role="group" aria-label="Save">
            {(saveError || saved) && (
              <div className="agents-editor__result">
                {saveError && <Notice tone="danger" live title="Not saved">{saveError}</Notice>}
                {saved && <Notice tone={saved.tone} live>{saved.text}</Notice>}
              </div>
            )}
            <Field label="What changed" optional className="agents-editor__note"><TextInput value={note} maxLength={200} placeholder="For the version list" onValueChange={setNote} /></Field>
            <Button variant="ghost" disabled={!dirty} onClick={() => { setDraftState(clone(agent.spec)); setSaved(null); setSaveError(null); }}>Discard changes</Button>
            <Button variant="primary" busy={busy} disabled={!dirty} onClick={() => void save()}>Save as version {agent.version + 1}</Button>
          </div>
        ) : undefined}
      >
        <Segmented<BuilderView> label="Show" value={view} onChange={setView}
          options={[{ value: "edit", label: agent.canEdit ? "Edit" : "Settings" }, { value: "versions", label: `Versions (${agent.versions.length})` }, { value: "prompt", label: "What the model is told" }]} />
        {!agent.canEdit && <Notice tone="info">Only the owner and the person who made it change it. You can read it and test it.</Notice>}
        {agent.warnings?.length > 0 && <Notice tone="warning" title="About its scope">{agent.warnings.join(" ")}</Notice>}
        {agent.canEdit && (agent.behindTemplate?.length ?? 0) > 0 && view === "edit" && <BehindTemplate agent={agent} csrfToken={csrfToken} dirty={dirty} onSettled={(next) => { setAgent(next); setDraftState(clone(next.spec)); onChanged(); }} />}
        {leaving && dirty && (
          <Notice tone="warning" live title="Your changes are not saved"
            action={<>
              <Button variant="ghost" onClick={() => setLeaving(null)}>Keep editing</Button>
              <Button variant="ghost" onClick={() => { const { go } = leaving; setDraftState(clone(agent.spec)); setLeaving(null); go(); }}>Drop the changes</Button>
              <Button variant="primary" busy={busy} onClick={() => void save().then((ok) => { const { go } = leaving; setLeaving(null); if (ok) go(); })}>{leaving.label}</Button>
            </>}>
            {leaving.label === "Save, then test" ? `Testing runs the saved version, v${agent.version}, and leaving this tab drops the changes.` : `Leaving drops the changes; the saved version, v${agent.version}, stays as it is.`}
          </Notice>
        )}
        {error && <Notice tone="danger" live>{error}</Notice>}
        {view === "edit" && <>
          <nav className="agents-sections" aria-label="Sections of the form">
            <ol>{sectionLinks.map(([id, title], index) => <li key={id}><button type="button" className="agents-sections__link" onClick={() => goTo(id)}><span className="agents-form__step">{index + 1}</span>{title}</button></li>)}</ol>
          </nav>
          <SpecForm draft={draft} setDraft={setDraft} catalog={catalog} disabled={!agent.canEdit} others={others} canGrant={canGrant} saved={agent.spec} apps={apps} use={agent.use ?? null} today={agent.budgetToday} />
        </>}
        {view === "versions" && <Versions agent={agent} csrfToken={csrfToken} now={now} onRolledBack={(next) => { setAgent(next); setDraftState(clone(next.spec)); setView("edit"); setSaved({ tone: "success", text: `Rolled back: version ${next.version} is the old one again.` }); onChanged(); }} />}
        {view === "prompt" && (
          <section className="agents-prompt" aria-label="What the model is told">
            <p className="agents-dim">BoxPilot's rules, then yours, as the saved version, v{agent.version}, has them.</p>
            <CodeBlock label="The system prompt" maxHeight="calc(70 * var(--viewport-h))">{agent.prompt}</CodeBlock>
          </section>
        )}
      </Panel>

      {view === "edit" && <Webhook agent={agent} csrfToken={csrfToken} onChanged={() => void load(agent.id, { keepDraft: true })} />}
      {view === "edit" && agent.canEdit && (
        <Panel className="agents-danger" title="Delete" padded>
          <p className="agents-dim">Deletes the agent, its versions and its notes. Its runs stay in the history.</p>
          <Button onClick={() => setConfirmDelete(true)}>Delete {agent.name}</Button>
        </Panel>
      )}

      {copying && <CopySheet agent={agent} csrfToken={csrfToken} onCreated={(id, template) => leave("Save, then open the copy", () => onCreated(id, template))} onClose={() => setCopying(false)} />}
      {confirmDelete && (
        <Sheet side="center" size="sm" kicker="Agents" title={`Delete ${agent.name}?`} onClose={() => setConfirmDelete(false)}
          footer={<><Button variant="ghost" onClick={() => setConfirmDelete(false)}>Keep it</Button><Button variant="primary" onClick={() => void remove()}>Delete</Button></>}>
          <p>Anything it has waiting is cancelled and a run in progress is stopped. This cannot be undone.</p>
          <StatusChip status="warning">{agent.versions.length} {agent.versions.length === 1 ? "version" : "versions"}</StatusChip>
        </Sheet>
      )}
    </div>
  );
}
