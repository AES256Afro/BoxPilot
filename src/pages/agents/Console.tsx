import { useCallback, useEffect, useRef, useState } from "react";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { relativeTime } from "../../home/format";
import { Button, EmptyState, Field, Notice, Panel, Select, StatusChip, Table, TextInput, Textarea, type TableColumn } from "../../ui";
import { agentsApi, followRun, type AgentSummary, type ModuleState, type Proposal, type Run, type ToolInfo } from "./api";
import { errorText, finishedRunStates, kindWords, runState, seconds, waitingWords } from "./format";
import type { RunnerWait } from "./setup";
import { PausedNotice, isHeld } from "./Paused";
import { ProposalCard } from "./ProposalCard";
import { RunView } from "./Trace";

/*
 * The test console (M37): ask an agent something, or run its routine once, and watch it work - the
 * trace arrives step by step as it happens - then read its answer and the cards it proposed, whose
 * steps are staged like any other. A viewer asks the agents that take their questions; the owner
 * and operators run any agent they may, as themselves. Earlier runs open here too.
 */

export interface ConsoleProps {
  agents: AgentSummary[];
  agentId: string | null;
  runId: string | null;
  /** A question typed elsewhere (a row's Ask box) that this console's box starts with. */
  draft?: string | null;
  csrfToken: string;
  role: string;
  now: number;
  /** Whether Agents are on, paused, or stopped: nothing starts while they are not running. */
  module: Pick<ModuleState, "enabled" | "paused" | "pausedUntil" | "killedAt">;
  /** The tool catalog, so the trace names each tool by its title. */
  tools?: ToolInfo[] | null;
  /** Whether this person may resume a paused agent (the owner and operators), and whether they are the owner. */
  canPause?: boolean;
  owner?: boolean;
  onResumeAll?: () => void;
  onResumeAgent?: (agent: AgentSummary) => void;
  /** Set while Agents are on and the runner is not answering. */
  runnerWait?: RunnerWait | null;
  onSelectAgent: (agentId: string) => void;
  onStage: (operation: PendingOperation) => void;
  onRunFinished: () => void;
}

/**
 * "Was this right?": one person's verdict on an answer, which the evaluation counts. Whoever may
 * change the agent can also say what the right answer holds: the question then joins its golden
 * questions, and every evaluation asks it again (M40).
 */
function Feedback({ run, csrfToken, canAddQuestion, onGiven }: { run: Run; csrfToken: string; canAddQuestion: boolean; onGiven: (feedback: NonNullable<Run["feedback"]>) => void }) {
  const [note, setNote] = useState("");
  const [words, setWords] = useState("");
  const [wrong, setWrong] = useState(false);
  const [added, setAdded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const give = async (verdict: "up" | "down") => {
    try {
      const expect = verdict === "down" && canAddQuestion ? words.split(",").map((word) => word.trim()).filter(Boolean) : [];
      const given = await agentsApi.feedback(csrfToken, run.id, verdict, verdict === "down" ? note : undefined, expect);
      onGiven(given);
      setAdded(Boolean(given.addedToEvaluation));
      setError(null);
      setWrong(false);
    } catch (requestError) { setError(errorText(requestError, "That was not saved")); }
  };
  return (
    <div className="agents-feedback" role="group" aria-label="Was this right?">
      <span className="agents-feedback__ask">Was this right?</span>
      {run.feedback?.mine && <StatusChip status={run.feedback.verdict === "up" ? "good" : "warning"}>{run.feedback.verdict === "up" ? "you said right" : "you said wrong"}</StatusChip>}
      <Button variant={run.feedback?.mine && run.feedback.verdict === "up" ? "secondary" : "ghost"} onClick={() => void give("up")} aria-pressed={run.feedback?.mine && run.feedback.verdict === "up"}>Right</Button>
      <Button variant={run.feedback?.mine && run.feedback.verdict === "down" ? "secondary" : "ghost"} onClick={() => setWrong(true)} aria-pressed={run.feedback?.mine && run.feedback.verdict === "down"}>Wrong</Button>
      {wrong && (
        <span className="agents-feedback__note">
          <TextInput aria-label="What was wrong" value={note} maxLength={300} placeholder="What was wrong (optional)" onValueChange={setNote} />
          {canAddQuestion && <TextInput aria-label="Words the right answer holds" value={words} maxLength={200} placeholder="Words a right answer holds, by commas: adds it to the evaluation" onValueChange={setWords} />}
          <Button onClick={() => void give("down")}>Send</Button>
        </span>
      )}
      {added && <Notice tone="success" live onDismiss={() => setAdded(false)}>The question is one of its golden questions now: every evaluation asks it again.</Notice>}
      {error && <Notice tone="danger" live>{error}</Notice>}
    </div>
  );
}

export function Console({ agents, agentId, runId, draft = null, csrfToken, role, now, module, tools = null, canPause = false, owner = false, onResumeAll, onResumeAgent, runnerWait = null, onSelectAgent, onStage, onRunFinished }: ConsoleProps) {
  const staff = role === "owner" || role === "operator";
  const usable = agents.filter((agent) => agent.canAsk || (staff && agent.canEdit) || (staff && role === "owner"));
  const agent = usable.find((entry) => entry.id === agentId) ?? usable[0] ?? null;
  const [question, setQuestion] = useState(draft ?? "");
  const [run, setRun] = useState<Run | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Run[] | null>(null);
  // The read of the earlier runs failed: said, with Try again, where it used to read "Reading…" for ever.
  const [historyFailed, setHistoryFailed] = useState(false);
  const stopFollowing = useRef<(() => void) | null>(null);
  // A supervisor's run that handed work on ends with "I asked X"; its answer comes in a follow-up run
  // once the specialists answer (2026-12-03, function 3.1). The run whose follow-up is awaited, while it is.
  const [awaiting, setAwaiting] = useState<string | null>(null);
  const awaitingRef = useRef<string | null>(null);
  // The page hands a new callback on every render; following a run must not restart because of it,
  // or the page's chosen run snaps back over the one opened from Earlier runs.
  const finishedCallback = useRef(onRunFinished);
  useEffect(() => { finishedCallback.current = onRunFinished; }, [onRunFinished]);

  // Which agent's runs the list is for: an answer for the agent chosen before is dropped, or it would
  // list that agent's runs under this one's name, and open its latest run here.
  const historyFor = useRef<string | null>(null);
  const readHistory = useCallback(async (id: string) => {
    historyFor.current = id;
    if (!staff) { setHistory([]); return; }
    try {
      const { runs } = await agentsApi.runs(id);
      if (historyFor.current === id) { setHistory(runs); setHistoryFailed(false); }
    } catch { if (historyFor.current === id) setHistoryFailed(true); }
  }, [staff]);

  const follow = useCallback((id: string) => {
    stopFollowing.current?.();
    // A run opened by hand ends the wait for another's follow-up.
    if (awaitingRef.current !== id) { awaitingRef.current = null; setAwaiting(null); }
    stopFollowing.current = followRun(id, (event) => {
      if (event.event === "snapshot") {
        setRun(event.data);
        if (finishedRunStates.has(event.data.state)) {
          finishedCallback.current();
          if (handsOn(event.data)) { awaitingRef.current = event.data.id; setAwaiting(event.data.id); }
        }
      } else if (event.event === "step") {
        setRun((current) => (current ? { ...current, steps: [...(current.steps ?? []).filter((step) => step.seq !== event.data.seq), event.data] } : current));
      } else if (event.event === "state") {
        setRun((current) => (current ? { ...current, state: event.data.state } : current));
      }
    });
  }, []);
  useEffect(() => () => stopFollowing.current?.(), []);
  // Reads the request until its follow-up appears, then follows that: at most twenty minutes, the
  // longest a specialist may take with its own run and a queue ahead of it.
  useEffect(() => {
    if (!awaiting) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const until = Date.now() + 20 * 60_000;
    const look = async () => {
      if (awaitingRef.current !== awaiting) return;
      try {
        const read = await agentsApi.run(awaiting);
        if (awaitingRef.current !== awaiting) return;
        const next = followUpOf(read);
        if (next) { awaitingRef.current = null; setAwaiting(null); follow(next); return; }
        setRun((current) => (current?.id === read.id ? { ...current, tree: read.tree } : current));
        if (!handsOn(read) || Date.now() > until) { awaitingRef.current = null; setAwaiting(null); return; }
      } catch { /* read again */ }
      timer = setTimeout(() => void look(), 3_000);
    };
    timer = setTimeout(() => void look(), 1_500);
    return () => { if (timer) clearTimeout(timer); };
  }, [awaiting, follow]);

  const currentId = agent?.id ?? null;
  useEffect(() => { if (currentId) { setHistory(null); setHistoryFailed(false); void readHistory(currentId); } }, [currentId, readHistory]);
  useEffect(() => { if (runId) follow(runId); }, [runId, follow]);
  // With nothing chosen, the agent's latest run opens, so the console never starts blank: once for
  // each agent chosen. It used to follow the latest again whenever the run on show was another
  // agent's, so opening a delegate's run from "One request, N runs" snapped straight back.
  const latest = history?.[0] && history[0].agentId === currentId ? history[0].id : null;
  const showing = run?.agentId ?? null;
  const openedLatestFor = useRef<string | null>(null);
  useEffect(() => {
    if (runId || !latest || !currentId || openedLatestFor.current === currentId) return;
    openedLatestFor.current = currentId;
    if (showing !== currentId) follow(latest);
  }, [runId, latest, showing, currentId, follow]);

  const start = async (kind: "ask" | "test") => {
    if (!agent) return;
    setBusy(true);
    try {
      const text = question.trim() || null;
      const started = kind === "ask" ? await agentsApi.ask(csrfToken, agent.id, text ?? "") : await agentsApi.test(csrfToken, agent.id, text);
      setRun(started);
      setError(null);
      // Emptied once the run has started, so a follow-up is typed straight in; the Run panel shows what was asked.
      setQuestion("");
      follow(started.id);
      void readHistory(agent.id);
    } catch (requestError) {
      setError(errorText(requestError, "The run could not start"));
    } finally {
      setBusy(false);
    }
  };
  const cancel = async () => {
    if (!run) return;
    try {
      // The reply carries no trace and no tree: merged, so stopping does not empty what was shown.
      const stopped = await agentsApi.cancel(csrfToken, run.id);
      setRun((current) => (current?.id === stopped.id ? { ...current, ...stopped, steps: stopped.steps ?? current.steps, tree: stopped.tree ?? current.tree } : stopped));
    } catch (requestError) { setError(errorText(requestError, "The run could not be stopped")); }
  };
  // M45.6: stopping a plan this run made; what waits on a person is withdrawn.
  const stopPlan = async (planId: string) => {
    try {
      const plan = await agentsApi.cancelPlan(csrfToken, planId);
      setRun((current) => (current?.plan?.id === plan.id ? { ...current, plan } : current));
    } catch (requestError) { setError(errorText(requestError, "The plan could not be stopped")); }
  };
  // Opening an earlier run shows it in the Run panel above, which is out of sight from the list.
  const open = (id: string) => {
    follow(id);
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    document.getElementById("agents-run")?.scrollIntoView?.({ behavior: reduced ? "auto" : "smooth", block: "start" });
  };
  const decided = (proposal: Proposal) => setRun((current) => (current ? { ...current, proposals: current.proposals.map((entry) => (entry.id === proposal.id ? proposal : entry)) } : current));

  if (!agent) {
    return <Panel title="Test" padded><EmptyState title={staff ? "No agent to test yet" : "No agent takes your questions yet"}>{staff ? "Make one from a template on the Build tab." : "The owner decides which agents viewers may ask."}</EmptyState></Panel>;
  }
  const running = run !== null && !finishedRunStates.has(run.state);
  const mayTest = staff && (agent.canEdit || role === "owner");
  // Off, paused, or this agent paused: the buttons wait, and the notice says why and offers the resume.
  const held = isHeld(module, agent);

  const columns: Array<TableColumn<Run>> = [
    { id: "state", header: "Outcome", cell: (entry) => <StatusChip status={runState(entry.state).status}>{runState(entry.state).label}</StatusChip> },
    { id: "what", header: "Asked or started by", cell: (entry) => <span className="agents-name"><span>{entry.question ?? entry.trigger?.title ?? kindWords[entry.kind]}</span><span className="agents-name__purpose">{kindWords[entry.kind]} · read as {entry.readRole}</span></span> },
    { id: "when", header: "When", hideOnPhone: true, cell: (entry) => <span className="agents-dim">{relativeTime(entry.finishedAt ?? entry.queuedAt, now) ?? ""}</span> },
    { id: "took", header: "Model", hideOnPhone: true, cell: (entry) => <span className="agents-mono">{seconds(entry.usage?.modelMs ?? null)}</span> },
    { id: "open", header: <span className="ui-visually-hidden">Open</span>, label: "Actions", className: "agents-actions-cell", cell: (entry) => (entry.id === run?.id
      ? <Button variant="secondary" onClick={() => open(entry.id)} aria-current="true" aria-label="Showing this run above">Showing</Button>
      : <Button variant="ghost" onClick={() => open(entry.id)} aria-label="Open this run">Open</Button>) },
  ];

  return (
    <div className="agents-console">
      <Panel className="agents-ask" title={staff ? "Ask or run" : "Ask"} padded>
        {agent.purpose && <p className="agents-quiet">{agent.purpose}</p>}
        <div className="agents-ask__form">
          <Field label="Agent">
            <Select value={agent.id} onValueChange={onSelectAgent} options={usable.map((entry) => ({ value: entry.id, label: entry.name }))} />
          </Field>
          <Field label="Question" hint={mayTest ? "Leave it empty to run its routine once: the digest, the check, whatever it does on its schedule." : undefined}>
            <Textarea rows={3} maxLength={2000} value={question} placeholder={agent.template === "pihole-watcher" ? "Is Pi-hole blocking, and are its lists fresh?" : "What runs on this server, and is anything failing?"} onValueChange={setQuestion} />
          </Field>
          <div className="agents-ask__actions">
            {agent.canAsk && <Button variant="primary" busy={busy} disabled={held || !question.trim() || running} onClick={() => void start("ask")}>Ask</Button>}
            {mayTest && <Button variant={agent.canAsk ? "secondary" : "primary"} busy={busy} disabled={held || running} onClick={() => void start("test")}>{question.trim() ? "Run with this question" : "Run once"}</Button>}
            {running && <Button variant="ghost" onClick={() => void cancel()}>Stop</Button>}
          </div>
          {held && <PausedNotice module={module} agent={agent} what="a question" canPause={canPause} owner={owner} onResumeAll={onResumeAll} onResumeAgent={onResumeAgent ? () => onResumeAgent(agent) : undefined} />}
          {error && <Notice tone="danger" live>{error}</Notice>}
        </div>
      </Panel>

      <Panel id="agents-run" className="agents-live" title="Run" count={run ? { status: runState(run.state).status, label: runState(run.state).label } : undefined}
        meta={run ? <>{run.agentName} · {relativeTime(run.startedAt ?? run.queuedAt, now) ?? "just now"}{running ? " · live" : ""}</> : undefined} padded>
        {!run
          ? <p className="agents-quiet">Ask something or run the agent once, and each step shows here as it happens.</p>
          : <>
              {run.state === "queued" && (runnerWait
                ? <Notice tone="warning" title={runnerWait.words} action={runnerWait.action ?? undefined}>It starts as soon as the runner does.</Notice>
                : <p className="agents-quiet" role="status">{waitingWords(true)}</p>)}
              {run.tree && run.tree.length > 1 && (
                <nav className="agents-tree" aria-label="This request's runs">
                  <span className="agents-step__label">One request, {run.tree.length} runs</span>
                  <ol>
                    {run.tree.map((entry) => (
                      <li key={entry.id} className="agents-tree__item" data-depth={Math.min(entry.depth, 3)} data-current={entry.id === run.id}>
                        <button type="button" className="agents-link" aria-current={entry.id === run.id ? "true" : undefined} onClick={() => follow(entry.id)}>{entry.agentName}</button>
                        <span className="agents-dim"> {kindWords[entry.kind]}</span>
                        <StatusChip status={runState(entry.state).status}>{runState(entry.state).label}</StatusChip>
                      </li>
                    ))}
                  </ol>
                </nav>
              )}
              {awaiting === run.id && <p className="agents-quiet" role="status">It asked the specialists. Their answers come back to {run.agentName}, and its answer opens here when it is written.</p>}
              <RunView run={run} tools={tools} onStopPlan={role === "viewer" ? undefined : (planId) => void stopPlan(planId)} />
              {/* Keyed by run: an open "Wrong" belongs to the run it was opened on. */}
              {finishedRunStates.has(run.state) && run.kind !== "index" && <Feedback key={run.id} run={run} csrfToken={csrfToken}
                canAddQuestion={Boolean(run.question) && run.kind !== "eval" && Boolean(agents.find((entry) => entry.id === run.agentId)?.canEdit)}
                onGiven={(feedback) => setRun((current) => (current ? { ...current, feedback } : current))} />}
              {run.proposals.length > 0 && (
                <div className="agents-cards__list">
                  {run.proposals.map((proposal) => <ProposalCard key={proposal.id} proposal={proposal} csrfToken={csrfToken} role={role} onStage={onStage} onDecided={decided} />)}
                </div>
              )}
            </>}
      </Panel>

      {staff && (
        <Panel className="agents-history" title="Earlier runs" count={history?.length}>
          {historyFailed && <Notice tone="warning" live title="The earlier runs could not be read" action={<Button onClick={() => void readHistory(agent.id)}>Try again</Button>}>{history ? "The list below is as it was last read." : undefined}</Notice>}
          <Table caption={`Runs of ${agent.name}`} columns={columns} rows={history ?? []} rowKey={(entry) => entry.id}
            rowStatus={(entry) => (["failed", "timeout", "killed"].includes(entry.state) ? "danger" : undefined)}
            empty={history === null ? (historyFailed ? "Not read." : "Reading the runs…") : "No runs yet."} />
        </Panel>
      )}
    </div>
  );
}

/** The follow-up of a run that handed work on: its own `continue` child in the request's tree. */
function followUpOf(run: Run): string | null {
  return run.tree?.find((entry) => entry.parentRunId === run.id && entry.kind === "continue")?.id ?? null;
}
/** Whether a finished run handed work to specialists whose answers it has not yet put together. */
function handsOn(run: Run): boolean {
  if (run.kind === "continue" || !["completed", "degraded"].includes(run.state)) return false;
  const handed = run.tree?.filter((entry) => entry.parentRunId === run.id && entry.kind === "handoff") ?? [];
  return handed.length > 0 && !followUpOf(run);
}
