import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useOperation } from "../../shell/ApproveDialog";
import { publishCardsWaiting } from "../../shell/cardsWaiting";
import { useUnsavedChanges } from "../../shell/unsaved";
import { Button, Notice, PageHeader, Sheet, Tabs, mayStart, useUrlParam, type TabItem } from "../../ui";
import { AgentBar } from "./AgentBar";
import { AgentList } from "./AgentList";
import { agentsApi, followRun, type AgentSummary, type Catalog, type Glance, type Overview, type Proposal, type Run, type RuntimeState } from "./api";
import { Builder } from "./Builder";
import { ConfirmSheet } from "./Confirm";
import { Console } from "./Console";
import { Evaluation } from "./Evaluation";
import { capsWords, errorText, finishedRunStates, mayAsk, moduleVerdict, runState, waitingWords } from "./format";
import { Knowledge } from "./Knowledge";
import { Docs } from "./Docs";
import { Memory } from "./Memory";
import { useOwnerPassword } from "../../ownerPassword";
import { PasswordSheet } from "./PasswordSheet";
import { SetupAction, chainSteps, runnerDetail, setupSteps, type RunnerWait } from "./setup";
import { Usage } from "./Usage";
import { ZulipPanel } from "./ZulipPanel";
import { ClaudePanel } from "./ClaudePanel";
import "./agents.css";

/*
 * Agents (M37): the section for building and running the server's own agents. The verdict first -
 * off, paused, stopped, or running cool - with the counts and the processor the runner uses against
 * its cap, and the switch for all of them: pause, pause until tomorrow, resume, the kill switch.
 * Then the tabs: the agents and the cards they left; the builder; the test console with its live
 * trace; the learning library; usage and the runtime; and the evaluation. Agents propose and never
 * act: every step on a card is staged by a person through the ordinary approval dialog.
 *
 * On while the runner is not answering, the verdict says what is missing - Unsloth, the model, the
 * runner started - and, for the owner, the header offers that step (setup.tsx); turning Agents on
 * opens it, and each step's dialog offers the next once it completes.
 */

type Tab = "agents" | "build" | "test" | "docs" | "memory" | "knowledge" | "usage" | "evaluation";
const allTabs: readonly Tab[] = ["agents", "build", "test", "docs", "memory", "knowledge", "usage", "evaluation"];

export interface AgentsPageProps {
  csrfToken: string;
  role?: string;
  now?: () => number;
}

/** The agent the page is on, kept in the address like the tab (?agent=<id>). */
function readAgentParam(): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("agent");
  return value && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}
/**
 * A run named in the address (?run=<id>), which a link from the team chat opens (M38): read once,
 * when the page opens, with the Test tab and the agent the same link names.
 */
function readRunParam(): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("run");
  return value && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}
/** A card named in the address (?card=<id>), which a card's link from the team chat opens (M108): read once. */
function readCardParam(): string | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("card");
  return value && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}
function writeParam(name: "agent" | "run" | "card", id: string | null) {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  if (id) url.searchParams.set(name, id); else url.searchParams.delete(name);
  window.history.replaceState(window.history.state, "", url);
}
const writeAgentParam = (id: string | null) => writeParam("agent", id);
/** The run on show (M107): a reload, or the address copied, opens it again. */
const writeRunParam = (id: string | null) => writeParam("run", id);

export default function AgentsPage({ csrfToken, role = "owner", now = Date.now }: AgentsPageProps) {
  const staff = role === "owner" || role === "operator";
  const [overview, setOverview] = useState<Overview | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [proposals, setProposals] = useState<Proposal[] | null>(null);
  const [glance, setGlance] = useState<Glance | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The Documentation Writer just made: its pages come once a week unless someone asks now (audit Q3.2).
  const [writable, setWritable] = useState<string | null>(null);
  const [tab, setTab] = useUrlParam<Tab>("tab", allTabs, "agents");
  const [agentId, setAgentIdState] = useState<string | null>(readAgentParam);
  const [runId, setRunId] = useState<string | null>(readRunParam);
  // Marked while the page is open; the address stops naming it once shown, so a reload is the plain list.
  const [focusCard] = useState<string | null>(readCardParam);
  const focusSeen = useCallback(() => writeParam("card", null), []);
  const [draft, setDraft] = useState<string | null>(null);
  const [turningOn, setTurningOn] = useState(false);
  // Turning Agents on explains what follows, so its sheet always shows; inside the window it asks no password.
  const password = useOwnerPassword({ now });
  // The kill switch asks first (M48.7): it cancels every run, and only the owner undoes it.
  const [confirmKill, setConfirmKill] = useState(false);
  // Pause all, Pause until tomorrow and the kill switch share one sheet: in the header they were
  // three look-alike buttons, the kill switch the faintest (audit design 1.2, visual V3.3).
  const [stopping, setStopping] = useState(false);
  const [busy, setBusy] = useState(false);
  const [jobsFinished, setJobsFinished] = useState(0);
  // The Build tab's form holds changes that are not saved; another tab would drop them, so it asks.
  const [buildDirty, setBuildDirty] = useState(false);
  // The Build tab's own question before its changes go: "Save, then switch", from the agent bar too.
  const buildLeave = useRef<((label: string, go: () => void) => void) | null>(null);
  // So does the owner's settings form on the Usage tab.
  const [usageDirty, setUsageDirty] = useState(false);
  // And the questions on the Evaluation tab (M109).
  const [evaluationDirty, setEvaluationDirty] = useState(false);
  const [leavingFor, setLeavingFor] = useState<Tab | null>(null);
  const evaluationDirtyChanged = useCallback((dirty: boolean) => { setEvaluationDirty(dirty); if (!dirty) setLeavingFor(null); }, []);
  // Another page of BoxPilot drops them too: the shell asks first (M111, audit usability 2.1).
  useUnsavedChanges(tab === "build" && buildDirty ? "Your changes on the Build tab are not saved. Leaving drops them; the saved version of the agent stays as it is."
    : tab === "usage" && usageDirty ? "The agents' settings you changed on the Usage tab are not saved. Leaving drops them."
      : tab === "evaluation" && evaluationDirty ? "The questions you changed on the Evaluation tab are not saved. Leaving drops them."
        : null);
  // A run the console was showing when another tab opened, followed here until it ends (M107).
  const [elsewhere, setElsewhere] = useState<{ run: Run; ended: boolean } | null>(null);

  const setAgentId = useCallback((id: string | null) => { setAgentIdState(id); writeAgentParam(id); }, []);

  // M107: a run that went on while another tab was open is followed until it ends, then said on the
  // page and in the browser tab's title: a person who went to read the cards hears of the answer.
  const elsewhereId = elsewhere && !elsewhere.ended ? elsewhere.run.id : null;
  useEffect(() => {
    if (!elsewhereId) return undefined;
    const ended = (run: Run) => setElsewhere((current) => (current?.run.id === elsewhereId ? { run, ended: true } : current));
    return followRun(elsewhereId, (event) => {
      if (event.event === "snapshot" && finishedRunStates.has(event.data.state)) ended(event.data);
      else if (event.event === "state" && finishedRunStates.has(event.data.state)) setElsewhere((current) => (current?.run.id === elsewhereId ? { run: { ...current.run, state: event.data.state }, ended: true } : current));
    });
  }, [elsewhereId]);
  const answeredElsewhere = elsewhere?.ended ?? false;
  const titleBefore = useRef<string | null>(null);
  useEffect(() => {
    if (!answeredElsewhere || typeof document === "undefined") return undefined;
    titleBefore.current = document.title;
    document.title = `Answered · ${document.title}`;
    return () => { if (titleBefore.current !== null) document.title = titleBefore.current; titleBefore.current = null; };
  }, [answeredElsewhere]);

  const refresh = useCallback(async () => {
    try {
      const next = await agentsApi.overview();
      setOverview(next);
      setError(null);
      if (staff) {
        agentsApi.proposals().then((value) => setProposals(value.proposals), () => setProposals(null));
        agentsApi.glance().then(setGlance, () => setGlance(null));
      }
    } catch (requestError) {
      setError(errorText(requestError, "Agents could not be read"));
    }
  }, [staff]);
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => { agentsApi.catalog().then(setCatalog, () => undefined); }, []);
  // While something runs or waits, the list reads again every five seconds; otherwise every half
  // minute. A runner that is not answering gets the fast rate for two minutes after the page opened,
  // Agents went on or a job ended (its install or start is one), not for as long as it stays off:
  // nothing changes then until someone acts (audit B3.2).
  const moduleOn = overview?.module.enabled ?? false;
  const runnerOnline = overview?.runner.online ?? false;
  const [changedAt, setChangedAt] = useState(() => now());
  useEffect(() => { setChangedAt(now()); }, [jobsFinished, moduleOn, now]);
  const working = (overview?.queue.running ?? 0) + (overview?.queue.queued ?? 0) > 0;
  const active = working || (moduleOn && !runnerOnline && now() - changedAt < 120_000);
  useEffect(() => {
    // Not while the tab is hidden (M50): three reads every five seconds went on in the background.
    const timer = setInterval(() => { if (typeof document === "undefined" || document.visibilityState !== "hidden") void refresh(); }, active ? 5_000 : 30_000);
    return () => clearInterval(timer);
  }, [active, refresh]);

  const { start, dialog } = useOperation(csrfToken, () => { setJobsFinished((count) => count + 1); void refresh(); });

  // What runs the model, read while the runner is not answering, so the page can say which step is
  // missing: when the page opens, when Agents are turned on or off, and when a job ends. Not on the
  // list's own poll: it asks the helper to look at the unit and the model cache.
  const [runtime, setRuntime] = useState<RuntimeState | null>(null);
  const readRuntime = useCallback(async () => {
    try { const next = await agentsApi.runtime(); setRuntime(next); return next; } catch { setRuntime(null); return null; }
  }, []);
  const loaded = overview !== null;
  useEffect(() => {
    if (staff && loaded && !runnerOnline) void readRuntime();
  }, [staff, loaded, runnerOnline, moduleOn, jobsFinished, readRuntime]);

  const moduleAction = async (work: () => Promise<unknown>, done: string) => {
    setBusy(true);
    try { await work(); setNotice(done); await refresh(); } catch (requestError) { setError(errorText(requestError, "That did not work")); } finally { setBusy(false); }
  };
  const agentAction = async (work: () => Promise<AgentSummary>, done: string) => {
    try { await work(); setNotice(done); await refresh(); } catch (requestError) { setError(errorText(requestError, "That did not work")); }
  };

  const open = (id: string, next: "build" | "test" | "evaluation", run?: string, question?: string) => {
    setAgentId(id); setRunId(run ?? null); writeRunParam(next === "test" ? run ?? null : null); setDraft(question || null); setTab(next);
    if (next === "test") setElsewhere(null);
  };
  /** Off the Test tab, no run is on show. Back on it, a run that went on elsewhere is the one shown. */
  const leaveFor = (next: Tab) => {
    setTab(next);
    if (next === "test" && elsewhere) { setAgentId(elsewhere.run.agentId); setRunId(elsewhere.run.id); writeRunParam(elsewhere.run.id); setElsewhere(null); return; }
    if (next !== "test") { setRunId(null); writeRunParam(null); }
  };
  const writePages = async (id: string) => {
    try {
      const run = await agentsApi.test(csrfToken, id, "Write all your pages now, from what your tools show today.");
      setWritable(null);
      setNotice(null);
      open(id, "test", run.id);
    } catch (requestError) { setError(errorText(requestError, "The pages could not be started")); }
  };
  const resumeAll = () => void moduleAction(() => agentsApi.resumeAll(csrfToken), "Agents are running again.");
  const resumeAgent = (agent: AgentSummary) => void agentAction(() => agentsApi.resume(csrfToken, agent.id), `${agent.name} is running again.`);
  const pauseAgent = (agent: AgentSummary) => void agentAction(() => agentsApi.pause(csrfToken, agent.id, null), `${agent.name} is paused.`);

  /**
   * Turn Agents on, then walk the owner through what is still missing to run them: the first step's
   * approval dialog opens, and each one's dialog offers the next when it completes, ending with the
   * runner started. Each is staged and approved at its own tier; closing a dialog stops the walk,
   * and the header offers the step that is still missing.
   */
  const turnOn = async (typed: string | null) => {
    await agentsApi.saveSettings(csrfToken, { ...(typed ? { password: typed } : {}), enabled: true });
    await refresh();
    const fresh = await readRuntime();
    const walk = chainSteps(setupSteps(fresh, { enabled: true }) ?? []);
    // The sheet closes in the same render as the first dialog opens, so focus moves to the dialog.
    setTurningOn(false);
    if (walk) start(walk);
    else setNotice(fresh ? "Agents are on." : "Agents are on. What runs them could not be read; the Usage tab shows whether anything is missing.");
  };
  const afterTurningOn = turningOn ? setupSteps(runtime, { enabled: true }) : null;

  // The Agents item's count follows the list as cards are decided here (M108).
  useEffect(() => {
    if (staff && proposals !== null) publishCardsWaiting(proposals.filter((proposal) => proposal.state === "open").length);
  }, [staff, proposals]);

  if (!overview) {
    return (
      <div className="agents-page">
        <PageHeader title="Agents" status={error ? { status: "unknown", label: "Not read" } : { status: "unknown", label: "Reading…" }} />
        {error && <Notice tone="danger" live title="Agents could not be read" action={<Button onClick={() => void refresh()}>Try again</Button>}>{error}</Notice>}
      </div>
    );
  }

  const { module, runner, agents, queue, can } = overview;
  const owner = role === "owner";
  // On, not paused, and the runner not answering: what is missing, and the step that fixes it.
  const down = module.enabled && !module.paused && !runner.online;
  const steps = down ? setupSteps(runtime, { enabled: true }) : null;
  const detail = down ? runnerDetail(runtime, steps) : {};
  const verdict = moduleVerdict(module, runner.online, queue.running, detail);
  const fix = steps?.length && steps.every((step) => mayStart(role, step.operation.operationId)) ? <SetupAction steps={steps} onStart={start} /> : null;
  const runnerWait: RunnerWait | null = down ? { words: waitingWords(false, detail), action: fix } : null;
  const cpu = runner.usage?.cpuPercent;
  const cap = runner.usage?.cpuQuotaPercent ?? null;
  // The runner's caps as the server reports them: the runtime's when it was read, else the runner's own.
  const caps = runtime?.caps ?? (runner.usage?.cpuQuotaPercent ? { cpuQuotaPercent: runner.usage.cpuQuotaPercent, memoryMaxBytes: runner.usage.memoryMaxBytes } : null);
  const cards = (proposals ?? []).filter((proposal) => proposal.state === "open").length;
  const selected = agents.find((agent) => agent.id === agentId)?.id ?? null;

  const tabs: Array<TabItem<Tab>> = [
    // While cards wait the count is theirs, beside the mark that means them (audit R1.2); the header says how many agents.
    { id: "agents", label: "Agents", ...(cards ? { count: cards, status: "warning" as const, statusLabel: `${cards === 1 ? "card" : "cards"} waiting` } : { count: agents.length }) },
    ...(can.create ? [{ id: "build" as const, label: "Build" }] : []),
    { id: "test", label: staff ? "Test" : "Ask" },
    { id: "docs", label: "Server docs" },
    ...(staff ? [{ id: "memory" as const, label: "Memory" }, { id: "knowledge" as const, label: "Knowledge" }] : []),
    { id: "usage", label: "Usage", ...(module.enabled && !runner.online ? { status: "warning" as const, statusLabel: detail.silent ? "the runner is not answering" : "the runner is stopped" } : {}) },
    ...(staff ? [{ id: "evaluation" as const, label: "Evaluation" }] : []),
  ];
  const shown = tabs.some((entry) => entry.id === tab) ? tab : "agents";
  const unsavedHere = (shown === "build" && buildDirty) || (shown === "usage" && usageDirty) || (shown === "evaluation" && evaluationDirty);

  const headerActions = (
    <>
      {owner && !module.enabled && <Button variant="primary" onClick={() => setTurningOn(true)}>Turn Agents on</Button>}
      {fix}
      {can.pause && module.enabled && !module.killedAt && (
        <Button busy={busy} aria-haspopup="dialog" onClick={() => setStopping(true)}>{module.paused ? "Stop…" : "Pause or stop…"}</Button>
      )}
      {can.pause && module.enabled && module.paused && (owner || !module.killedAt) && (
        <Button variant="primary" busy={busy} onClick={resumeAll}>Resume all</Button>
      )}
    </>
  );

  return (
    <div className="agents-page">
      {dialog}
      <PageHeader
        title="Agents"
        status={{ status: verdict.status, label: verdict.label }}
        summary={verdict.sentence ?? undefined}
        // Each figure stays with its word, so a narrow header breaks between pairs, never "8 / cards" (audit V3.3).
        meta={<>
          <span className="agents-part"><b>{agents.length}</b> {agents.length === 1 ? "agent" : "agents"}</span> · <span className="agents-part"><b>{queue.running}</b> running</span> · <span className="agents-part"><b>{queue.queued}</b> waiting</span>
          {staff ? <> · <span className="agents-part"><b>{cards}</b> {cards === 1 ? "card" : "cards"}</span></> : null}
          {runner.online && cpu !== undefined ? <> · <span className="agents-part">CPU <b>{cpu}%</b>{cap ? ` of ${cap}%` : null}</span></> : null}
          {module.inQuietHours ? <> · <span className="agents-part">quiet hours</span></> : null}
        </>}
        actions={headerActions}
        about={!staff ? <>
          <p>Agents are small assistants that run on this server's own model. You can ask the ones the owner opened to you; they answer from what a viewer may read, and the Server docs tab has the pages they keep for everyone.</p>
        </> : <>
          <p>Agents are small assistants that run on this server's own model: they learn what is here, answer questions about it, watch Pi-hole or the backups, write a digest each morning and suggest fixes.</p>
          <p>Agents read. They change something only through an operation you gave them leave for; everything else is a card you approve, each step staged at its own tier as on any other page. They run in their own capped service ({capsWords(caps)}, this machine only), one run at a time, and everything pauses with one switch.</p>
        </>}
      />

      {error && <Notice tone="danger" live onDismiss={() => setError(null)}>{error}</Notice>}
      {notice && <Notice tone="success" live onDismiss={() => { setNotice(null); setWritable(null); }}
        action={writable ? <Button onClick={() => void writePages(writable)}>Write the pages now</Button> : undefined}>{notice}</Notice>}

      {elsewhere?.ended && shown !== "test" && (
        <Notice tone={runState(elsewhere.run.state).status === "danger" ? "warning" : "success"} live
          title={elsewhere.run.state === "completed" || elsewhere.run.state === "degraded" ? `${elsewhere.run.agentName} answered` : `${elsewhere.run.agentName}'s run ended: ${runState(elsewhere.run.state).label}`}
          action={<Button onClick={() => open(elsewhere.run.agentId, "test", elsewhere.run.id)}>Open it</Button>} onDismiss={() => setElsewhere(null)}>
          {elsewhere.run.question ? `You asked: “${elsewhere.run.question.length > 120 ? `${elsewhere.run.question.slice(0, 119)}…` : elsewhere.run.question}”` : undefined}
        </Notice>
      )}

      {leavingFor && unsavedHere && (
        <Notice tone="warning" live title="Your changes are not saved"
          action={<>
            <Button variant="primary" onClick={() => setLeavingFor(null)}>Keep editing</Button>
            <Button variant="ghost" onClick={() => { const next = leavingFor; setLeavingFor(null); setBuildDirty(false); setUsageDirty(false); setEvaluationDirty(false); leaveFor(next); }}>Drop the changes</Button>
          </>}>
          {shown === "usage"
            ? "Leaving the Usage tab drops them; the settings stay as they were. Save settings is at the foot of the Settings panel."
            : shown === "evaluation"
              ? "Leaving the Evaluation tab drops the questions you changed; the saved ones stay as they are. Save the questions is under them."
              : "Leaving the Build tab drops them; the saved version stays as it is. Save is at the foot of the form."}
        </Notice>
      )}

      <Tabs<Tab> label="Agents" tabs={tabs} value={shown} onChange={(next) => {
        if (unsavedHere && next !== shown) { setLeavingFor(next); return; }
        setLeavingFor(null); leaveFor(next);
      }}>
        {(current) => {
          // One picker for the four tabs about one agent (M111, audit design 3.2), each tab's own
          // list: everyone on Build, those a person may ask on Test, those they may change elsewhere.
          const bar = (usable: AgentSummary[], value: string | null, pick: (id: string) => void, extra?: ReactNode) => (
            <AgentBar agents={usable} agentId={value} onPick={pick} placeholder={value ? undefined : "Choose an agent"} canPause={can.pause} onPause={pauseAgent} onResume={resumeAgent}>{extra}</AgentBar>
          );
          const resolved = (usable: AgentSummary[]) => usable.find((agent) => agent.id === selected)?.id ?? usable[0]?.id ?? null;
          const guarded = (label: string, go: () => void) => (buildLeave.current ? buildLeave.current(label, go) : go());
          if (current === "build") {
            return <>
              {bar(agents, selected, (id) => { if (id !== selected) guarded("Save, then switch", () => setAgentId(id)); },
                selected && can.create ? <Button variant="ghost" onClick={() => guarded("Save, then start a new one", () => setAgentId(null))}>New agent</Button> : null)}
              <Builder agentId={selected} agents={agents} catalog={catalog} canCreate={can.create} canGrant={can.configure} csrfToken={csrfToken} now={now()} leaveRef={buildLeave}
              onCreated={(id, template) => {
                setAgentId(id);
                setWritable(template === "doc-writer" ? id : null);
                setNotice(template === "doc-writer"
                  ? "Made. It writes its pages once a week; write them now to have them today. Change anything below; each save is a version you can roll back."
                  : "Made. Change anything below; each save is a version you can roll back.");
                void refresh();
              }}
              onChanged={() => void refresh()} onDeleted={() => { setAgentId(null); setTab("agents"); setNotice("Deleted."); void refresh(); }}
              onTest={(id) => open(id, "test")} onDirty={(dirty) => { setBuildDirty(dirty); if (!dirty) setLeavingFor(null); }} />
            </>;
          }
          if (current === "test") {
            const askable = agents.filter(mayAsk);
            return <>
              {bar(askable, resolved(askable), (id) => { setAgentId(id); setRunId(null); writeRunParam(null); })}
              <Console key={draft ?? ""} agents={agents} agentId={selected} runId={runId} draft={draft} csrfToken={csrfToken} role={role} now={now()} module={module} tools={catalog?.tools ?? null} runnerWait={runnerWait}
                canPause={can.pause} owner={owner} onResumeAll={resumeAll} onResumeAgent={resumeAgent}
                onShowRun={writeRunParam} onLeftRunning={(run) => setElsewhere({ run, ended: false })}
                onStage={start} onRunFinished={() => void refresh()} />
            </>;
          }
          if (current === "docs") return <Docs now={now()} tools={catalog?.tools ?? null} />;
          const editable = agents.filter((agent) => agent.canEdit);
          if (current === "memory") {
            return <>
              {bar(editable, resolved(editable), setAgentId)}
              <Memory agents={agents} agentId={selected} csrfToken={csrfToken} role={role} now={now()} tools={catalog?.tools ?? null} onOpenBuild={can.create ? (id) => open(id, "build") : undefined} onWritePages={(id) => void writePages(id)} />
            </>;
          }
          if (current === "knowledge") return <Knowledge csrfToken={csrfToken} role={role} now={now()} onStart={start} refreshKey={jobsFinished} />;
          if (current === "usage") {
            return <>
              <Usage module={module} csrfToken={csrfToken} role={role} now={now()} onStart={start} onModuleChanged={() => void refresh()} refreshKey={jobsFinished} onDirty={(dirty) => { setUsageDirty(dirty); if (!dirty) setLeavingFor(null); }} />
              {/* The team chat (M38) and Claude (M45.3): set up once, so here and not under the list of agents (audit design 9.1). */}
              {staff && <ZulipPanel csrfToken={csrfToken} role={role} now={now()} onStart={start} refreshKey={jobsFinished} agents={overview.agents} />}
              {staff && <ClaudePanel role={role} now={now()} owner={owner} onStart={start} refreshKey={jobsFinished} />}
            </>;
          }
          if (current === "evaluation") {
            return <>
              {bar(editable, resolved(editable), setAgentId)}
              <Evaluation agents={agents} agentId={selected} csrfToken={csrfToken} now={now()} module={module} tools={catalog?.tools ?? null}
                canPause={can.pause} owner={owner} onResumeAll={resumeAll} onResumeAgent={resumeAgent}
                onOpenRun={(id, run) => open(id, "test", run)} onDirty={evaluationDirtyChanged} />
            </>;
          }
          return <>
            <AgentList overview={overview} proposals={proposals} glance={glance} csrfToken={csrfToken} role={role} now={now()} runnerWait={runnerWait} focusCard={focusCard} onFocusSeen={focusSeen}
              onOpen={open} onNew={() => { setAgentId(null); setTab("build"); }}
              onPause={(agent, until) => void agentAction(() => agentsApi.pause(csrfToken, agent.id, until), until ? `${agent.name} is paused until 07:00 tomorrow.` : `${agent.name} is paused.`)}
              onResume={(agent) => void agentAction(() => agentsApi.resume(csrfToken, agent.id), `${agent.name} is running again.`)}
              onStage={start} onProposalDecided={() => void refresh()} onTurnOn={owner ? () => setTurningOn(true) : null} onUsage={() => setTab("usage")}
              onRaised={setNotice} onDeleted={(agent) => { setNotice(`${agent.name} was deleted.`); void refresh(); }} />
          </>;
        }}
      </Tabs>

      {stopping && (
        <Sheet side="center" size="sm" kicker="Agents" title={module.paused ? "Stop every agent" : "Pause or stop every agent"} onClose={() => setStopping(false)}
          footer={<Button variant="ghost" onClick={() => setStopping(false)}>Cancel</Button>}>
          {!module.paused && <>
            <p>Pausing holds new work, and a run in progress is stopped. Anyone who may pause can resume.</p>
            <div className="agents-stop__pause">
              <Button busy={busy} onClick={() => { setStopping(false); void moduleAction(() => agentsApi.pauseAll(csrfToken, "tomorrow"), "Every agent is paused until 07:00 tomorrow."); }}>Pause until tomorrow</Button>
              <Button variant="primary" busy={busy} onClick={() => { setStopping(false); void moduleAction(() => agentsApi.pauseAll(csrfToken, null), "Every agent is paused. Nothing new starts until you resume them."); }}>Pause until I resume</Button>
            </div>
          </>}
          <Notice tone="danger" title="Kill switch" action={<Button onClick={() => { setStopping(false); setConfirmKill(true); }}>Stop every agent…</Button>}>
            Cancels every run, withdraws the steps they staged, and stops every plan. {owner ? "Only you, the owner, start them again." : "Only the owner starts them again."}
          </Notice>
        </Sheet>
      )}
      {confirmKill && (
        <ConfirmSheet onClose={() => setConfirmKill(false)} failed="The agents could not be stopped" confirmation={{
          title: "Stop every agent now?",
          body: <>
            <p>Every run is cancelled, a run in progress is told to stop, and every agent is paused. Steps the agents staged that still wait for approval are withdrawn, and every plan stops. The cards stay.</p>
            <p>{owner ? "Only you, the owner, start them again." : "Only the owner starts them again."} Pause all is the gentler switch: it holds new work, and anyone who may pause can resume.</p>
          </>,
          confirmLabel: "Stop every agent",
          cancelLabel: "Keep running",
          onConfirm: async () => { await agentsApi.kill(csrfToken); setNotice("Stopped: runs cancelled, the model told to stop. Only the owner starts agents again."); await refresh(); },
        }} />
      )}
      {turningOn && (
        <PasswordSheet title="Turn Agents on" confirmLabel="Turn on" owner={password} onClose={() => setTurningOn(false)} onConfirm={turnOn}>
          <p>Agents read this server's facts and send them to the model on this machine, nowhere else. The runner has hard caps ({capsWords(caps)}); each agent has a budget. You can pause everything at any time.</p>
          {afterTurningOn === null
            ? <p>Then whatever is missing (Unsloth, the model, the runner), one approval at a time.</p>
            : afterTurningOn.length > 0 && <>
                <p>Then {afterTurningOn.length === 1 ? "one step" : `${afterTurningOn.length} steps`}, each approved at its own tier, the next offered as the one before it finishes:</p>
                <ol className="agents-setup">{afterTurningOn.map((step) => <li key={step.id}>{step.operation.title}</li>)}</ol>
              </>}
        </PasswordSheet>
      )}
    </div>
  );
}
