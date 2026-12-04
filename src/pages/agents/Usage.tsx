import { useCallback, useEffect, useRef, useState } from "react";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { relativeTime } from "../../home/format";
import { Button, Field, KeyValue, MetricStrip, MetricTile, Notice, Panel, Progress, Select, StatusChip, Switch, Table, Tag, TextInput, mayStart, type KnownOperation, riskOf, type Status, type TableColumn } from "../../ui";
import { agentsApi, type LibraryModel, type ModuleState, type RuntimeDriver, type RuntimeState, type Usage as UsageState } from "./api";
import { bytes, duration, errorText, gibibytes, minutesOf, processorWords, secondsOf } from "./format";
import { useOwnerPassword } from "../../ownerPassword";
import { ConfirmSheet } from "./Confirm";
import { PasswordSheet, sendWithoutPassword } from "./PasswordSheet";
import { SetupAction, chainSteps, downloadStep, enableStep, installStep, modelParameters, setupSteps, unitUp, type SetupStep, type SetupStepId } from "./setup";

/*
 * Usage and the runtime (M37). First whether agents are running cool, from the runner's own cgroup:
 * the processor and memory it uses now against the hard caps the kernel holds it to, and whether
 * it was held back at its limit. Then the caps themselves, today's budgets per agent and the queue.
 * Then what runs the model: Unsloth, the capped runner unit, and the model library - size, time to
 * download, memory against the cap and speed before anything is fetched - each step an operation
 * approved at its tier, and each offering the next that is missing once it completes (setup.tsx).
 * While Agents are on and the runner is stopped, the Model tile says the model cannot load until it
 * starts, with the step that starts it. The owner's settings close the tab.
 */

export interface UsageProps {
  module: ModuleState;
  csrfToken: string;
  role: string;
  now: number;
  onStart: (operation: PendingOperation) => void;
  onModuleChanged: () => void;
  /** Bumped by the page when a job the tab started has finished, so it reads again. */
  refreshKey: number;
  /** Told whether the settings form holds changes that are not saved, so the page can ask before another tab drops them. */
  onDirty?: (dirty: boolean) => void;
}

const driverWords: Record<RuntimeDriver, string> = { unsloth: "Unsloth", "llama-server": "llama.cpp's llama-server", external: "A model server already on this machine", fake: "The demo's stand-in model" };

function coolness(usage: UsageState): { status: Status; label: string } {
  // The quota set now (M40): raised while someone waits, the background one otherwise.
  const cap = usage.runner.usage?.cpuQuotaPercent ?? usage.caps.cpuQuotaPercent;
  const cpu = usage.runner.usage?.cpuPercent ?? null;
  if (!usage.runner.online || cpu === null) return { status: "unknown", label: "Not measured" };
  if (cpu >= cap * 0.9) return { status: "warning", label: "At its cap" };
  return { status: "good", label: "Running cool" };
}

/** About how much more memory a larger context takes while the model is loaded: a 4B model's cache is about 150 KB a token. */
/** A ceiling as typed: empty is none (the template's figure), anything else a whole number the server checks. */
function ceilingOf(text: string, scale = 1): number | null {
  if (!text.trim()) return null;
  const value = Number(text);
  // A figure the browser let through as not a number is sent as one the server refuses, never as "none".
  return Number.isFinite(value) ? Math.round(value * scale) : -1;
}

function contextMemory(from: number, to: number): string {
  const bytes = Math.max(0, to - from) * 150_000;
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

export function Usage({ module, csrfToken, role, now, onStart, onModuleChanged, refreshKey, onDirty }: UsageProps) {
  const [usage, setUsage] = useState<UsageState | null>(null);
  const [runtime, setRuntime] = useState<RuntimeState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ driver: RuntimeDriver; endpoint: string; idleStopMinutes: string; contextTokens: string; quietStart: string; quietEnd: string; notify: boolean; runsPerDay: string; /** Typed in minutes; saved in seconds, as the server has it. */ modelMinutesPerDay: string; embeddings: boolean; waiting: string; background: string; compareNightly: boolean; /** M58: empty is no ceiling past the template's. */ raiseSteps: string; raiseTokens: string; raiseMinutes: string } | null>(null);
  // The settings as last read or saved, in the form's own shape: what the draft is held against.
  const [baseline, setBaseline] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<null | "settings" | "off">(null);
  const [saving, setSaving] = useState(false);
  // Inside the window a password opened, a save goes without the sheet (M111, audit QoL 6.1).
  const password = useOwnerPassword();
  const [saved, setSaved] = useState<string | null>(null);
  const owner = role === "owner";
  // The runtime is read in the helper for staff only: a viewer's copy would say "not read" throughout (audit usability 6.1).
  const staff = owner || role === "operator";

  const read = useCallback(async () => {
    try {
      const [nextUsage, nextRuntime] = await Promise.all([agentsApi.usage(), agentsApi.runtime()]);
      setUsage(nextUsage);
      setRuntime(nextRuntime);
      setError(null);
    } catch (requestError) {
      setError(errorText(requestError, "Usage could not be read"));
    }
  }, []);
  useEffect(() => { void read(); }, [read, refreshKey]);
  // The live numbers every ten seconds while the tab is open: the runner reports them itself. Not
  // while it is hidden: a request renews the session, and a tab left open would keep it alive.
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState !== "hidden") void agentsApi.usage().then(setUsage, () => undefined); }, 10_000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!runtime || draft) return;
    const first = {
      driver: runtime.settings.driver, endpoint: runtime.settings.endpoint ?? "", idleStopMinutes: String(runtime.settings.idleStopMinutes ?? 60), contextTokens: String(runtime.settings.contextTokens ?? 8192), quietStart: module.quietHours.start, quietEnd: module.quietHours.end, notify: module.notify,
      runsPerDay: String(module.budget?.runsPerDay ?? 300), modelMinutesPerDay: minutesOf(module.budget?.modelSecondsPerDay ?? 21_600), embeddings: module.embeddings !== false, compareNightly: module.evaluation?.compareNightly === true,
      waiting: String(module.cores?.waiting ?? 8), background: String(module.cores?.background ?? 4),
      raiseSteps: String(module.raiseCeiling?.stepsPerRun ?? ""), raiseTokens: String(module.raiseCeiling?.tokensPerRun ?? ""), raiseMinutes: module.raiseCeiling?.runSeconds ? String(module.raiseCeiling.runSeconds / 60) : "",
    };
    setDraft(first);
    setBaseline(JSON.stringify(first));
  }, [runtime, draft, module]);

  // Unsaved settings are guarded as the Build tab's form is: the browser asks before the page
  // closes or reloads, and the page is told, so another tab of Agents asks too.
  const dirty = Boolean(owner && draft && baseline !== null && JSON.stringify(draft) !== baseline);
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

  if (!usage || !runtime) {
    return error
      ? <Notice tone="danger" live title="Usage could not be read" action={<Button onClick={() => void read()}>Try again</Button>}>{error}</Notice>
      : <Panel title="Right now" padded><p className="agents-quiet">Reading…</p></Panel>;
  }

  const { caps } = usage;
  const live = usage.runner.usage;
  const verdict = coolness(usage);
  const cpu = live?.cpuPercent ?? null;
  const cores = usage.module.cores ?? module.cores ?? null;
  // The cap the kernel holds it to now: raised while someone waits (M40), the background one otherwise.
  const capNow = live?.cpuQuotaPercent ?? caps.cpuQuotaPercent;
  const installed = runtime.installed;
  const unsloth = runtime.unsloth;
  const service = installed?.service ?? null;
  const operation = (operationId: string, title: string, parameters: Record<string, unknown>, preview: string) => onStart({ operationId, title, parameters, preview: <span>{preview}</span> });
  const may = (operationId: KnownOperation) => mayStart(role, operationId);
  // What is still missing to run an agent, in order. A step pressed here opens with the ones after
  // it chained, so installing Unsloth goes on to the model and the runner, one approval at a time.
  const steps = setupSteps(runtime, { enabled: module.enabled });
  const walkFrom = (id: SetupStepId, alone: SetupStep) => {
    const index = steps?.findIndex((step) => step.id === id) ?? -1;
    onStart((steps && index >= 0 ? chainSteps(steps, index) : null) ?? alone.operation);
  };
  // On, and the runner not answering: the model cannot load, and the tile says what starts it.
  const down = module.enabled && !usage.runner.online;
  const silent = unitUp(service?.active);
  const fix = down && steps?.length && steps.every((step) => mayStart(role, step.operation.operationId)) ? <SetupAction steps={steps} onStart={onStart} /> : null;
  const modelLoaded = usage.runner.online && live?.modelLoaded === true;

  const perAgent = usage.today.perAgent;
  const priority = `CPUWeight=${caps.cpuWeight} · Nice ${caps.nice} · IOSchedulingClass=${caps.ioSchedulingClass}`;
  const modelColumns: Array<TableColumn<LibraryModel>> = [
    {
      id: "model", header: "Model", cell: (model) => (
        <span className="agents-name">
          <span className="agents-model__title">{model.title}{model.recommended && <Tag tone="accent">recommended</Tag>}{model.current && <Tag tone="good">in use</Tag>}</span>
          <span className="agents-name__purpose">{model.note}</span>
        </span>
      ),
    },
    { id: "size", header: "Download", hideOnPhone: true, cell: (model) => <span className="agents-mono">{bytes(model.preview.bytes)} · {model.preview.fastMinutes}–{model.preview.slowMinutes} min</span> },
    { id: "memory", header: "Memory", cell: (model) => <span className="agents-mono" data-fits={model.fitsCap}>{bytes(model.memoryBytes)}{model.fitsCap ? "" : " · over the cap"}</span> },
    { id: "speed", header: "Speed", hideOnPhone: true, cell: (model) => <span className="agents-mono">{model.measured ? `${Math.round(model.measured.generatePerSecond)} tokens/s on this server` : `${model.tokensPerSecond} tokens/s elsewhere`}</span> },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "agents-actions-cell", cell: (model) => (
        <span className="agents-actions">
          {!model.downloaded && may("agents.model.download") && (
            <Button risk={riskOf("agents.model.download")} onClick={() => (model.current ? walkFrom("download", downloadStep(model)) : onStart(downloadStep(model).operation))} aria-label={`Download ${model.title}`}>Download</Button>
          )}
          {model.downloaded && !model.current && may("agents.model.switch") && (
            <Button risk={riskOf("agents.model.switch")} onClick={() => operation("agents.model.switch", `Use ${model.title} for agents`, modelParameters(model), "The next run uses it. The model in use now stays downloaded, to switch back to.")} aria-label={`Use ${model.title}`}>Use</Button>
          )}
          {model.downloaded && !model.current && may("agents.model.remove") && (
            <Button risk={riskOf("agents.model.remove")} onClick={() => operation("agents.model.remove", `Remove ${model.title}`, modelParameters(model), `Frees about ${bytes(model.preview.bytes)}.`)} aria-label={`Remove ${model.title}`}>Remove</Button>
          )}
          {model.downloaded && <StatusChip status="good">downloaded</StatusChip>}
        </span>
      ),
    },
  ];

  const saveSettings = async (typed: string | null) => {
    if (!draft) return;
    const runtimeChange = { driver: draft.driver, idleStopMinutes: Number.parseInt(draft.idleStopMinutes, 10), contextTokens: Number.parseInt(draft.contextTokens, 10), ...(draft.driver === "external" ? { endpoint: draft.endpoint.trim() } : {}) };
    await agentsApi.saveSettings(csrfToken, {
      ...(typed ? { password: typed } : {}), quietHours: { start: draft.quietStart, end: draft.quietEnd }, notify: draft.notify, runtime: runtimeChange, embeddings: draft.embeddings, evaluation: { compareNightly: draft.compareNightly },
      budget: { runsPerDay: Number.parseInt(draft.runsPerDay, 10), modelSecondsPerDay: secondsOf(draft.modelMinutesPerDay) ?? Number.NaN },
      ...(cores ? { cores: { waiting: Number.parseInt(draft.waiting, 10), background: Number.parseInt(draft.background, 10) } } : {}),
      raiseCeiling: { stepsPerRun: ceilingOf(draft.raiseSteps), tokensPerRun: ceilingOf(draft.raiseTokens), runSeconds: ceilingOf(draft.raiseMinutes, 60) },
    });
    setBaseline(JSON.stringify(draft));
    setSaved("Saved. The next run uses these settings.");
    onModuleChanged();
    await read();
  };
  const save = async () => {
    setSaving(true);
    try {
      if (await sendWithoutPassword(password, saveSettings) === "ask") setConfirm("settings");
    } catch (requestError) {
      setError(errorText(requestError, "The settings could not be saved"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="agents-tab agents-usage">
      {error && <Notice tone="danger" live onDismiss={() => setError(null)}>{error}</Notice>}

      <Panel className="agents-now" title="Right now" count={{ status: verdict.status, label: verdict.label }}
        meta={usage.runner.online ? <>runner <b>{usage.runner.version ?? "?"}</b> · seen {relativeTime(usage.runner.lastSeenAt, now) ?? "just now"}</> : service && !silent ? "the runner is stopped" : "the runner is not answering"} padded>
        <MetricStrip label="The runner right now: processor, memory, model and time held back">
          <MetricTile label="Processor" value={cpu === null ? "—" : `${cpu}%`} caption={`of a ${capNow}% cap (${processorWords(capNow)}${cores?.now.burst ? ", while someone waits" : ""})`} status={verdict.status} bar={cpu === null ? undefined : { value: cpu, max: capNow }} />
          <MetricTile label="Memory" value={live ? bytes(live.memoryBytes) : "—"} caption={`of ${gibibytes(live?.memoryMaxBytes ?? caps.memoryMaxBytes)}${live?.memoryPeakBytes ? ` · peak ${bytes(live.memoryPeakBytes)}` : ""}`}
            status={live ? (live.memoryBytes > caps.memoryMaxBytes * 0.9 ? "warning" : "good") : "unknown"} bar={live ? { value: live.memoryBytes, max: live.memoryMaxBytes ?? caps.memoryMaxBytes } : undefined} />
          <MetricTile label="Model" value={modelLoaded ? "Loaded" : "Not loaded"}
            caption={modelLoaded ? live?.model ?? "" : usage.runner.online ? "starts when a run needs it, stops when idle" : silent ? "cannot load until the runner answers" : "cannot load until the runner starts"}
            status={modelLoaded ? "good" : down ? "warning" : "neutral"}>
            {fix}
          </MetricTile>
          <MetricTile label="Held back" value={live ? `${Math.round(live.throttledMs / 1000)} s` : "—"} caption="time it wanted more processor than its limit" status={live ? "neutral" : "unknown"} />
        </MetricStrip>
        {live && !live.cgroup && <p className="agents-dim">Measured from the runner's own process: it is not running in its capped unit.</p>}
      </Panel>

      <div className="agents-split">
        <Panel className="agents-caps" title="Hard caps" meta={<code>{caps.unit}</code>} padded
          footer="Enforced by the kernel through systemd, for the runner and its model together.">
          <KeyValue layout="rows" items={[
            ...(cores
              ? [
                  { id: "cpu", label: "Processors", value: `${cores.background} in the background · ${cores.waiting} while you wait`, mono: true },
                  { id: "quota", label: "Processors now", value: `${processorWords(capNow)} (${capNow}%)${cores.now.burst ? " · raised while someone waits" : ""}`, mono: true, status: cores.now.error ? "warning" as const : undefined },
                ]
              : [{ id: "cpu", label: "Processor", value: `${caps.cpuQuotaPercent}% (CPUQuota)`, mono: true }]),
            // In words when it is the idle priority the unit ships with; the settings themselves on hover, and as they are when they are anything else.
            { id: "weight", label: "Priority", value: <span title={priority}>{caps.cpuWeight === "idle" ? "only when nothing else wants the processor" : priority}</span>, mono: true },
            { id: "memory", label: "Memory", value: `${gibibytes(caps.memoryMaxBytes)} · no swap`, mono: true },
            { id: "tasks", label: "Tasks", value: String(caps.tasksMax), mono: true },
            { id: "threads", label: "Model threads", value: cores ? `one a processor${cores.physical ? `, ${cores.physical} at most (its cores)` : ""}` : String(caps.modelThreads), mono: true },
            { id: "network", label: "Network", value: "this machine only", mono: true },
          ]} />
          {cores?.now.error && <p className="agents-dim">The last change of processors did not take: {cores.now.error.message}. Runs go with {cores.background} until it does.</p>}
        </Panel>

        <Panel className="agents-today" title="Today" meta={<><b>{usage.today.runs}</b> runs · <b>{duration(usage.today.modelSeconds)}</b> of model time · <b>{usage.queue.queued}</b> waiting{usage.queue.dropped ? <> · <b>{usage.queue.dropped}</b> dropped</> : null}</>} padded>
          {usage.module.budget && (
            <div className="agents-budget agents-budget--all">
              <span className="agents-budget__name">All agents</span>
              <Progress label="All agents: runs" value={usage.module.budget.runsUsed} max={usage.module.budget.runsPerDay} detail={`${usage.module.budget.runsUsed}/${usage.module.budget.runsPerDay} runs`} status={usage.module.budget.runsUsed >= usage.module.budget.runsPerDay ? "warning" : "good"} />
              <Progress label="All agents: model time" value={Math.round(usage.module.budget.modelMsUsed / 1000)} max={usage.module.budget.modelSecondsPerDay} detail={`${duration(Math.round(usage.module.budget.modelMsUsed / 1000))} of ${duration(usage.module.budget.modelSecondsPerDay)}`} status={usage.module.budget.modelMsLeft <= 0 ? "warning" : "good"} />
            </div>
          )}
          {perAgent.length === 0 ? <p className="agents-quiet">No agents yet.</p> : (
            <ul className="agents-budgets">
              {perAgent.map((entry) => (
                <li key={entry.agentId} className="agents-budget">
                  <span className="agents-budget__name">{entry.name}</span>
                  <Progress label={`${entry.name}: runs`} value={entry.runs} max={entry.runsPerDay} detail={`${entry.runs}/${entry.runsPerDay} runs`} status={entry.runs >= entry.runsPerDay ? "warning" : "good"} />
                  <Progress label={`${entry.name}: model time`} value={entry.modelSeconds} max={entry.modelSecondsPerDay} detail={`${duration(entry.modelSeconds)} of ${duration(entry.modelSecondsPerDay)}`} status={entry.modelSeconds >= entry.modelSecondsPerDay ? "warning" : "good"} />
                </li>
              ))}
            </ul>
          )}
          {/* M44: what the agents' shared findings spared this week. */}
          {usage.findings && (
            <KeyValue layout="columns" className="agents-findings-use" items={[
              { id: "saved", label: "Runs saved by using findings this week", value: String(usage.findings.runsSaved), mono: true, status: usage.findings.runsSaved ? "good" : "neutral" },
              { id: "answers", label: "Answers that used another agent's findings", value: String(usage.findings.answers), mono: true },
            ]} />
          )}
        </Panel>
      </div>

      {staff ? <>
      <Panel className="agents-runtime" title="Runtime" count={installed?.runtime?.installed ? { status: "good", label: "installed" } : installed ? { status: "neutral", label: "not installed" } : { status: "unknown", label: "not read" }}
        meta={<>{driverWords[runtime.settings.driver]}{unsloth.version ? <> · <b>{unsloth.version}</b></> : null}</>} padded
        actions={
          <span className="agents-actions">
            {installed && !installed.runtime?.installed && may("agents.runtime.install") && <Button risk={riskOf("agents.runtime.install")} onClick={() => walkFrom("install", installStep())}>Install Unsloth</Button>}
            {service && service.active !== "active" && may("agents.runtime.enable") && module.enabled && <Button risk={riskOf("agents.runtime.enable")} onClick={() => walkFrom("enable", enableStep(runtime))}>Start the runner</Button>}
            {service && service.active === "active" && may("agents.runtime.disable") && <Button risk={riskOf("agents.runtime.disable")} onClick={() => operation("agents.runtime.disable", "Stop the agents runner", {}, "Stops the runner and any model it runs. Agents wait until it starts again.")}>Stop the runner</Button>}
          </span>
        }>
        {unsloth.version && !unsloth.version.includes(unsloth.testedVersion) && (
          <Notice tone="warning" title={`Unsloth ${unsloth.version} is not the release BoxPilot was measured with`}>
            BoxPilot's numbers and flags come from {unsloth.testedVersion}. It still runs with its tools off and on this machine only; check a run or two before relying on it.
          </Notice>
        )}
        <KeyValue layout="columns" items={[
          { id: "unsloth", label: "Unsloth", value: installed?.runtime?.installed ? unsloth.version ?? "installed" : installed ? "not installed" : "not read", mono: true, status: installed?.runtime?.installed ? "good" : installed ? "neutral" : "unknown" },
          { id: "tested", label: "Measured with", value: unsloth.testedVersion, mono: true },
          { id: "unit", label: "Runner unit", value: service ? `${service.active}${service.enabled && service.enabled !== "unknown" ? ` · ${service.enabled}` : ""}` : "not read", mono: true, status: service ? (service.active === "active" ? "good" : service.active === "failed" ? "danger" : "neutral") : "unknown" },
          { id: "runner", label: "Runner", value: usage.runner.online ? "answering" : "not answering", mono: true, status: usage.runner.online ? "good" : module.enabled ? "warning" : "neutral" },
          { id: "model", label: "Model", value: runtime.settings.repo.replace(/^unsloth\//, ""), mono: true },
          { id: "disk", label: "Free for models", value: bytes(installed?.diskFreeBytes ?? null), mono: true },
        ]} />
      </Panel>

      {runtime.newer && (
        <Notice tone="info" title={`Unsloth published Qwen ${runtime.newer.version} at ${runtime.newer.parameters}B`}>
          A card on the Agents tab offers its download and the switch; nothing changes until you approve both. Checked {relativeTime(runtime.checkedAt, now) ?? "today"}.
        </Notice>
      )}

      <Panel className="agents-models" title="Models" count={runtime.library.length} meta="Unsloth's 4-bit Qwen 3.5 builds that read text and images">
        <Table caption="Models agents can use" columns={modelColumns} rows={runtime.library} rowKey={(model) => model.id} rowStatus={(model) => (model.current ? "good" : undefined)} />
      </Panel>
      </> : <p className="agents-quiet">The runtime and the models are for the owner and operators to look after.</p>}

      {staff && !owner && <p className="agents-quiet">The owner sets quiet hours, the limits for all agents together and the processors they use, here.</p>}

      {owner && draft && (
        <Panel className="agents-settings" title="Settings" padded
          footer={<div className="agents-editor__foot">
            {module.enabled && <Button onClick={() => setConfirm("off")}>Turn Agents off</Button>}
            <Button variant="primary" busy={saving} disabled={!dirty} onClick={() => void save()}>Save settings</Button>
          </div>}>
          {saved && <Notice tone="success" live onDismiss={() => setSaved(null)}>{saved}</Notice>}
          {(usage.context?.limitedRuns ?? 0) > 0 && (
            <Notice tone="warning" title={`${usage.context!.limitedRuns} ${usage.context!.limitedRuns === 1 ? "run" : "runs"} this week answered early because what ${usage.context!.limitedRuns === 1 ? "it" : "they"} read filled the model's context`}>
              The context is {Number(usage.context!.tokens ?? 0).toLocaleString()} tokens. A survey that reads seven tools needs more. A larger context is set below: 16,384 is recommended, about {contextMemory(usage.context!.tokens ?? 0, 16384)} more memory while the model is loaded, which fits the runner's cap; the memory tile above says what is free.
            </Notice>
          )}
          <div className="agents-form__grid">
            <Field label="What runs the model">
              <Select value={draft.driver} onValueChange={(value) => setDraft({ ...draft, driver: value as RuntimeDriver })}
                options={(["unsloth", "llama-server", "external"] as const).map((driver) => ({ value: driver, label: driverWords[driver] }))} />
            </Field>
            {draft.driver === "external" && <Field label="Its address" hint="On this machine only"><TextInput mono value={draft.endpoint} placeholder="http://127.0.0.1:8080" onValueChange={(value) => setDraft({ ...draft, endpoint: value })} /></Field>}
            <Field label="Stop an idle model server after" hint="minutes, 5 to 720"><TextInput mono type="number" min={5} max={720} value={draft.idleStopMinutes} onValueChange={(value) => setDraft({ ...draft, idleStopMinutes: value })} /></Field>
            {draft.driver !== "external" && (
              <Field label="Model context" hint="what one run can read at once; more context, more memory while the model is loaded">
                <Select value={draft.contextTokens} onValueChange={(value) => setDraft({ ...draft, contextTokens: value })}
                  options={[...new Set([8192, 16384, 32768, Number.parseInt(draft.contextTokens, 10) || 8192])].sort((a, b) => a - b).map((tokens) => ({ value: String(tokens), label: `${tokens.toLocaleString()} tokens${tokens === 8192 ? " (the default)" : tokens === 16384 ? ` (recommended: about ${contextMemory(8192, tokens)} more memory, inside the cap)` : ` (about ${contextMemory(8192, tokens)} more memory)`}` }))} />
              </Field>
            )}
            <Field label="Quiet hours from"><TextInput mono type="time" value={draft.quietStart} onValueChange={(value) => setDraft({ ...draft, quietStart: value })} /></Field>
            <Field label="Until"><TextInput mono type="time" value={draft.quietEnd} onValueChange={(value) => setDraft({ ...draft, quietEnd: value })} /></Field>
          </div>
          <div className="agents-form__grid">
            <Field label="Runs a day, all agents together" hint="10 to 2,000"><TextInput mono type="number" min={10} max={2000} value={draft.runsPerDay} onValueChange={(value) => setDraft({ ...draft, runsPerDay: value })} /></Field>
            <Field label="Thinking time a day (minutes), all together" hint={<><span>1 to 1,440</span>{(secondsOf(draft.modelMinutesPerDay) ?? 0) >= 3600 ? <> · {duration(secondsOf(draft.modelMinutesPerDay))}</> : null}</>}><TextInput mono type="number" step="any" min={1} max={1440} value={draft.modelMinutesPerDay} onValueChange={(value) => setDraft({ ...draft, modelMinutesPerDay: value })} /></Field>
          </div>
          {/* M58: set once, so an agent whose routine outgrew its template is not left to the owner each time. */}
          <p className="agents-dim">When two scheduled runs in a row run out, BoxPilot raises that limit to the template's. Past it, it may go up to these; leave one empty to stop at the template's.</p>
          <div className="agents-form__grid">
            <Field label="Tool rounds a run, at most" hint="1 to 20"><TextInput mono type="number" min={1} max={20} value={draft.raiseSteps} onValueChange={(value) => setDraft({ ...draft, raiseSteps: value })} /></Field>
            <Field label="Reading room a run, at most" hint="tokens, 500 to 96,000"><TextInput mono type="number" min={500} max={96000} value={draft.raiseTokens} onValueChange={(value) => setDraft({ ...draft, raiseTokens: value })} /></Field>
            <Field label="Time limit a run, at most" hint="minutes, up to 60"><TextInput mono type="number" step="any" min={0.5} max={60} value={draft.raiseMinutes} onValueChange={(value) => setDraft({ ...draft, raiseMinutes: value })} /></Field>
          </div>
          {cores && (
            <div className="agents-form__grid">
              {/* M40: the owner's two numbers; the kernel holds the runner to whichever a run has. */}
              <Field label="Processors while you wait" hint={`${cores.limits.min} to ${cores.ceiling}: your questions, the Test tab, Zulip`}>
                <TextInput mono type="number" min={cores.limits.min} max={cores.ceiling} value={draft.waiting} onValueChange={(value) => setDraft({ ...draft, waiting: value })} />
              </Field>
              <Field label="Processors in the background" hint={`${cores.limits.min} to ${cores.ceiling}: schedules, events, learning, the nightly evaluation`}>
                <TextInput mono type="number" min={cores.limits.min} max={cores.ceiling} value={draft.background} onValueChange={(value) => setDraft({ ...draft, background: value })} />
              </Field>
            </div>
          )}
          {cores && <p className="agents-dim">This server has {cores.processors} processors{cores.physical ? ` (${cores.physical} cores)` : ""}; agents never get the last {cores.limits.keepFree}. The model runs a thread for each processor{cores.physical ? `, ${cores.physical} at most` : ""}; a change of threads restarts it, which takes a few seconds.</p>}
          <Switch label="Agents may tell me what is important" description="Through BoxPilot's notifications, a few times a day at most." checked={draft.notify} onChange={(checked) => setDraft({ ...draft, notify: checked })} />
          <Switch label="Search memory by meaning" description="Embeddings from the model server, made in quiet hours; off, memory is searched by words only." checked={draft.embeddings} onChange={(checked) => setDraft({ ...draft, embeddings: checked })} />
          <Switch label="Compare with Claude every night" description="The nightly evaluation asks each question on this server's model and on Claude, side by side on the Evaluation tab. Claude's answers cost money, within its monthly cap." checked={draft.compareNightly} onChange={(checked) => setDraft({ ...draft, compareNightly: checked })} />
          {draft.driver === "llama-server" && <Notice tone="info">llama.cpp's own server from the Unsloth install: no Python layer and no Studio, idle at nothing, but without Unsloth's tool-call repair. It was measured for embeddings, not yet for chat.</Notice>}
        </Panel>
      )}

      {confirm === "settings" && (
        <PasswordSheet title="Save the agents' settings" confirmLabel="Save" owner={password} onClose={() => setConfirm(null)} onConfirm={saveSettings}>
          <p>How agents run and where the server's facts go.</p>
        </PasswordSheet>
      )}
      {/* The safe direction, as Pause all and the kill switch are: no password (M111). */}
      {confirm === "off" && (
        <ConfirmSheet onClose={() => setConfirm(null)} failed="Agents could not be turned off" confirmation={{
          title: "Turn Agents off?",
          body: "Nothing runs until they are on again, and the runner stops its model. Agents, their versions and their notes are kept.",
          confirmLabel: "Turn off",
          cancelLabel: "Keep them on",
          onConfirm: async () => { await agentsApi.saveSettings(csrfToken, { enabled: false }); onModuleChanged(); await read(); },
        }} />
      )}
    </div>
  );
}
