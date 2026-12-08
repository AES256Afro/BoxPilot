import { useCallback, useEffect, useRef, useState } from "react";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { relativeTime } from "../../home/format";
import { Button, EmptyState, Field, Notice, Panel, Select, StatusChip, Table, TextInput, Textarea, type TableColumn } from "../../ui";
import { agentsApi, followRun, type AgentSummary, type Conversation, type ModuleState, type Proposal, type Run, type RunKind, type ToolInfo } from "./api";
import { errorText, finishedRunStates, kindWords, mayAsk, mayTest, runState, seconds, sendKeyHint, waitingWords } from "./format";
import type { RunnerWait } from "./setup";
import { PausedNotice, isHeld } from "./Paused";
import { ProposalCard } from "./ProposalCard";
import { RunView } from "./Trace";

/*
 * The test console (M37): ask an agent something, or run its routine once, and watch it work - the
 * trace arrives step by step as it happens - then read its answer and the cards it proposed, whose
 * steps are staged like any other. A viewer asks the agents that take their questions; the owner
 * and operators run any agent they may, as themselves. Earlier runs open here too, for everyone:
 * a viewer's own, the owner's all (M107).
 */

/** The run list's kinds, as a person picks them (M107). */
const runGroups: Array<{ value: string; label: string; kinds: RunKind[] }> = [
  { value: "all", label: "Every run", kinds: [] },
  { value: "questions", label: "Questions", kinds: ["ask", "manual"] },
  { value: "schedule", label: "On its schedule", kinds: ["schedule"] },
  { value: "events", label: "Events and webhooks", kinds: ["event", "webhook"] },
  { value: "team", label: "Hand-offs and follow-ups", kinds: ["handoff", "continue"] },
  { value: "eval", label: "Evaluation", kinds: ["eval"] },
  { value: "learn", label: "Learning and indexing", kinds: ["learn", "index", "describe"] },
];
const kindsOf = (group: string) => runGroups.find((entry) => entry.value === group)?.kinds ?? [];
/** What a screen reader hears as a run moves on: one line for each state it reaches. */
const stateWords = (run: Run) => (run.state === "queued" ? `${run.agentName} has the question and starts soon.`
  : run.state === "running" ? `${run.agentName} is working on it.`
    : run.state === "completed" || run.state === "degraded" ? `${run.agentName} answered.`
      : `${run.agentName}'s run ended: ${runState(run.state).label}.`);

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
  /** The run on show, for the address (?run=), so a reload or a copied address opens it again. */
  onShowRun?: (runId: string | null) => void;
  /** The console closed while a run went on: the page says when it ends (M107). */
  onLeftRunning?: (run: Run) => void;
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
  // Which verdict's words are open: Wrong asks what a right answer holds; after Right (M109, audit
  // QoL 8.2) the answer just called right can be asked every night too.
  const [open, setOpen] = useState<"down" | "keep" | null>(null);
  const [added, setAdded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const said = (run.feedback?.mine && run.feedback.verdict) || null;
  const give = async (verdict: "up" | "down", withWords = false) => {
    try {
      const expect = withWords && canAddQuestion ? words.split(",").map((word) => word.trim()).filter(Boolean) : [];
      const given = await agentsApi.feedback(csrfToken, run.id, verdict, verdict === "down" ? note : undefined, expect);
      onGiven(given);
      setAdded(Boolean(given.addedToEvaluation));
      setError(null);
      setOpen(null);
      setWords("");
    } catch (requestError) { setError(errorText(requestError, "That was not saved")); }
  };
  return (
    <div className="agents-feedback" role="group" aria-label="Was this right?">
      <span className="agents-feedback__ask">Was this right?</span>
      {said && <StatusChip status={said === "up" ? "good" : "warning"}>{said === "up" ? "you said right" : "you said wrong"}</StatusChip>}
      <Button variant={said === "up" ? "secondary" : "ghost"} onClick={() => void give("up")} aria-pressed={said === "up"}>Right</Button>
      <Button variant={said === "down" ? "secondary" : "ghost"} onClick={() => { setOpen("down"); setWords(""); }} aria-pressed={said === "down"}>Wrong</Button>
      {said === "up" && canAddQuestion && open !== "keep" && !added && <Button variant="ghost" onClick={() => { setOpen("keep"); setWords(""); }}>Ask this every night</Button>}
      {open === "down" && (
        <span className="agents-feedback__note">
          <TextInput aria-label="What was wrong" value={note} maxLength={300} placeholder="What was wrong (optional)" onValueChange={setNote} />
          {canAddQuestion && <TextInput aria-label="Words the right answer holds" value={words} maxLength={200} placeholder="Words a right answer holds, by commas: adds it to the evaluation" onValueChange={setWords} />}
          <Button onClick={() => void give("down", true)}>Send</Button>
        </span>
      )}
      {open === "keep" && (
        <span className="agents-feedback__note">
          <TextInput aria-label="Words this answer holds" value={words} maxLength={200} placeholder="Words from this answer a right one must hold, by commas" onValueChange={(next) => { setWords(next); setError(null); }} />
          <Button disabled={!words.trim()} onClick={() => void give("up", true)}>Add it to the evaluation</Button>
          <Button variant="ghost" onClick={() => setOpen(null)}>Cancel</Button>
        </span>
      )}
      {added && <Notice tone="success" live onDismiss={() => setAdded(false)}>The question is one of its golden questions now: every evaluation asks it again.</Notice>}
      {error && <Notice tone="danger" live>{error}</Notice>}
    </div>
  );
}

/**
 * The reply to a question the agent asked back (M108, audit QoL 5.1): asked of the same agent, with
 * its question and what was first asked carried as data, so nothing is typed twice.
 */
function AnswerBack({ run, csrfToken, onStarted }: { run: Run; csrfToken: string; onStarted: (run: Run) => void }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      onStarted(await agentsApi.ask(csrfToken, run.agentId, text.trim(), { runId: run.id }));
      setText("");
      setError(null);
    } catch (requestError) {
      setError(errorText(requestError, "The answer could not be sent"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="agents-answerback" onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <Field label="Your answer" hint={sendKeyHint().trim() || undefined}>
        <Textarea rows={2} maxLength={2000} value={text} onValueChange={(next) => { setText(next); setError(null); }}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } }} />
      </Field>
      <span className="agents-answerback__send"><Button type="submit" variant="primary" busy={busy} disabled={!text.trim()}>Answer</Button></span>
      {error && <Notice tone="danger" live>{error}</Notice>}
    </form>
  );
}

/**
 * What the agent keeps of this person's conversation with it (M107): anyone who asks sees their own,
 * and forgets it here. Read again when a run ends, since the run adds to it.
 */
function ConversationLine({ agent, csrfToken, readKey }: { agent: AgentSummary; csrfToken: string; readKey: number }) {
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    agentsApi.conversation(agent.id).then((value) => { if (live) setConversation(value); }, () => { if (live) setConversation(null); });
    return () => { live = false; };
  }, [agent.id, readKey]);
  const turns = conversation?.thread?.turns.filter((turn) => turn.role === "user").length ?? 0;
  if (!conversation?.kept || (!turns && !conversation.thread?.summary)) return null;
  const forget = async () => {
    try {
      await agentsApi.forgetThread(csrfToken, agent.id);
      setConversation({ ...conversation, thread: null });
      setError(null);
    } catch (requestError) { setError(errorText(requestError, "It could not forget the conversation")); }
  };
  return (
    <div className="agents-ask__conversation">
      <p className="agents-quiet">{agent.name} remembers {turns === 1 ? "your last question" : turns ? `your last ${turns} questions` : "your earlier questions in short"} and its answers, and reads them with your next one.</p>
      <Button variant="ghost" onClick={() => void forget()}>Forget the conversation</Button>
      {error && <Notice tone="danger" live>{error}</Notice>}
    </div>
  );
}

export function Console({ agents, agentId, runId, draft = null, csrfToken, role, now, module, tools = null, canPause = false, owner = false, onResumeAll, onResumeAgent, runnerWait = null, onShowRun, onLeftRunning, onSelectAgent, onStage, onRunFinished }: ConsoleProps) {
  const staff = role === "owner" || role === "operator";
  const usable = agents.filter(mayAsk);
  const agent = usable.find((entry) => entry.id === agentId) ?? usable[0] ?? null;
  const [question, setQuestion] = useState(draft ?? "");
  const [run, setRun] = useState<Run | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<Run[] | null>(null);
  // The read of the earlier runs failed: said, with Try again, where it used to read "Reading…" for ever.
  const [historyFailed, setHistoryFailed] = useState(false);
  // M107: the list narrowed by kind and by words, and paged back with Show older.
  const [group, setGroup] = useState("all");
  const [words, setWords] = useState("");
  const [searched, setSearched] = useState("");
  const [more, setMore] = useState(false);
  const [readingOlder, setReadingOlder] = useState(false);
  // Read again when a run ends: the conversation line.
  const [ended, setEnded] = useState(0);
  // What a screen reader is told as the run on show moves on (M107): kept with the run and state it is for.
  const [announced, setAnnounced] = useState({ key: "", words: "" });
  const [sending, setSending] = useState(false);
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
    const key = JSON.stringify([id, group, searched]);
    historyFor.current = key;
    try {
      const page = await agentsApi.runs(id, { kinds: kindsOf(group), q: searched });
      if (historyFor.current === key) { setHistory(page.runs); setMore(Boolean(page.more)); setHistoryFailed(false); }
    } catch { if (historyFor.current === key) setHistoryFailed(true); }
  }, [group, searched]);
  const readOlder = async (id: string) => {
    const last = history?.at(-1);
    if (!last) return;
    const key = historyFor.current;
    setReadingOlder(true);
    try {
      const page = await agentsApi.runs(id, { before: last.id, kinds: kindsOf(group), q: searched });
      if (historyFor.current === key) { setHistory((current) => [...(current ?? []), ...page.runs.filter((entry) => !(current ?? []).some((known) => known.id === entry.id))]); setMore(Boolean(page.more)); }
    } catch { setHistoryFailed(true); } finally { setReadingOlder(false); }
  };
  // The words narrow the list once typing pauses, not at every key.
  useEffect(() => {
    const timer = setTimeout(() => setSearched(words.trim()), 350);
    return () => clearTimeout(timer);
  }, [words]);

  const showRun = useRef(onShowRun);
  useEffect(() => { showRun.current = onShowRun; }, [onShowRun]);
  const follow = useCallback((id: string) => {
    stopFollowing.current?.();
    showRun.current?.(id);
    // A run opened by hand ends the wait for another's follow-up.
    if (awaitingRef.current !== id) { awaitingRef.current = null; setAwaiting(null); }
    stopFollowing.current = followRun(id, (event) => {
      if (event.event === "snapshot") {
        setRun(event.data);
        if (finishedRunStates.has(event.data.state)) {
          finishedCallback.current();
          setEnded((count) => count + 1);
          if (handsOn(event.data)) { awaitingRef.current = event.data.id; setAwaiting(event.data.id); }
        }
      } else if (event.event === "step") {
        setRun((current) => (current ? { ...current, steps: [...(current.steps ?? []).filter((step) => step.seq !== event.data.seq), event.data] } : current));
      } else if (event.event === "state") {
        setRun((current) => (current ? { ...current, state: event.data.state } : current));
      }
    });
  }, []);
  // Leaving the tab with a run still going: the page follows it from here and says when it ends.
  const runRef = useRef(run);
  runRef.current = run;
  const leftRunning = useRef(onLeftRunning);
  useEffect(() => { leftRunning.current = onLeftRunning; }, [onLeftRunning]);
  useEffect(() => () => {
    stopFollowing.current?.();
    const current = runRef.current;
    if (current && !finishedRunStates.has(current.state)) leftRunning.current?.(current);
  }, []);
  // One line for each state the run on show reaches, not for each step: a polite region, so it waits its turn.
  if (run && announced.key !== `${run.id}:${run.state}`) setAnnounced({ key: `${run.id}:${run.state}`, words: stateWords(run) });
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
  useEffect(() => { if (currentId) { setHistory(null); setMore(false); setHistoryFailed(false); void readHistory(currentId); } }, [currentId, readHistory]);
  useEffect(() => { if (runId) follow(runId); }, [runId, follow]);
  // With nothing chosen, the agent's latest run opens, so the console never starts blank: once for
  // each agent chosen. It used to follow the latest again whenever the run on show was another
  // agent's, so opening a delegate's run from "One request, N runs" snapped straight back.
  const latest = group === "all" && !searched && history?.[0] && history[0].agentId === currentId ? history[0].id : null;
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
      // The Ask button waits while the run goes on, and a button that is turned off loses the focus:
      // it goes to the question box, where the next question is typed (M107).
      document.querySelector<HTMLTextAreaElement>(".agents-ask textarea")?.focus();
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
  // M107: a person's own finished answer, sent to the owner as one card.
  const sendToOwner = async () => {
    if (!run) return;
    setSending(true);
    try {
      const { card } = await agentsApi.sendToOwner(csrfToken, run.id);
      setRun((current) => (current?.id === run.id ? { ...current, proposals: [...current.proposals, card] } : current));
      setError(null);
    } catch (requestError) { setError(errorText(requestError, "The answer could not be sent")); } finally { setSending(false); }
  };
  const decided = (proposal: Proposal) => setRun((current) => (current ? { ...current, proposals: current.proposals.map((entry) => (entry.id === proposal.id ? proposal : entry)) } : current));

  if (!agent) {
    return <Panel title={staff ? "Test" : "Ask"} padded><EmptyState title={staff ? "No agent to test yet" : "No agent takes your questions yet"}>{staff ? "Make one from a template on the Build tab." : "The owner decides which agents viewers may ask."}</EmptyState></Panel>;
  }
  const running = run !== null && !finishedRunStates.has(run.state);
  const testable = mayTest(agent);
  // Off, paused, or this agent paused: the buttons wait, and the notice says why and offers the resume.
  const held = isHeld(module, agent);
  const send = () => { if (!busy && !held && !running && (agent.canAsk ? question.trim() : testable)) void start(agent.canAsk ? "ask" : "test"); };
  // Someone who asked sees the run as theirs: the server gives `requestedBy` only to the person who asked and to the owner.
  const mine = run?.mine ?? Boolean(run?.requestedBy);
  const sent = run?.proposals.some((proposal) => proposal.flags?.sentBy) ?? false;
  const sendable = run !== null && !owner && Boolean(run.requestedBy) && (run.kind === "ask" || run.kind === "manual") && (run.state === "completed" || run.state === "degraded") && Boolean(run.answer);

  const columns: Array<TableColumn<Run>> = [
    { id: "state", header: "Outcome", cell: (entry) => <StatusChip status={runState(entry.state).status}>{runState(entry.state).label}</StatusChip> },
    { id: "what", header: staff ? "Asked or started by" : "Asked", cell: (entry) => <span className="agents-name"><span>{entry.question ?? entry.trigger?.title ?? kindWords[entry.kind]}</span>{staff && <span className="agents-name__purpose">{kindWords[entry.kind]} · read as {entry.readRole}</span>}</span> },
    { id: "when", header: "When", hideOnPhone: true, cell: (entry) => <span className="agents-dim">{relativeTime(entry.finishedAt ?? entry.queuedAt, now) ?? ""}</span> },
    ...(staff ? [{ id: "took", header: "Model", hideOnPhone: true, cell: (entry: Run) => <span className="agents-mono">{seconds(entry.usage?.modelMs ?? null)}</span> }] : []),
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
          <Field label="Question" hint={`${sendKeyHint(agent.canAsk ? "asks" : "runs it")}${testable ? "Leave it empty to run its routine once: the digest, the check, whatever it does on its schedule." : ""}`.trim() || undefined}>
            <Textarea rows={3} maxLength={2000} value={question} placeholder={agent.template === "pihole-watcher" ? "Is Pi-hole blocking, and are its lists fresh?" : "What runs on this server, and is anything failing?"} onValueChange={setQuestion}
              onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); send(); } }} />
          </Field>
          <div className="agents-ask__actions">
            {agent.canAsk && <Button variant="primary" busy={busy} disabled={held || !question.trim() || running} onClick={() => void start("ask")}>Ask</Button>}
            {testable && <Button variant={agent.canAsk ? "secondary" : "primary"} busy={busy} disabled={held || running} onClick={() => void start("test")}>{question.trim() ? "Run with this question" : "Run once"}</Button>}
            {/* A viewer stops their own question (M107); staff stop any run they may see. */}
            {running && (staff || mine) && <Button variant="ghost" onClick={() => void cancel()}>Stop</Button>}
          </div>
          <ConversationLine agent={agent} csrfToken={csrfToken} readKey={ended} />
          {held && <PausedNotice module={module} agent={agent} what="a question" canPause={canPause} owner={owner} onResumeAll={onResumeAll} onResumeAgent={onResumeAgent ? () => onResumeAgent(agent) : undefined} />}
          {error && <Notice tone="danger" live>{error}</Notice>}
        </div>
      </Panel>

      <p className="ui-visually-hidden" role="status" aria-live="polite">{announced.words}</p>
      <Panel id="agents-run" className="agents-live" title={staff ? "Run" : "Answer"} count={run ? { status: runState(run.state).status, label: runState(run.state).label } : undefined}
        meta={run ? <>{run.agentName} · {relativeTime(run.startedAt ?? run.queuedAt, now) ?? "just now"}{running ? " · live" : ""}</> : undefined} padded>
        {!run
          ? <p className="agents-quiet">{staff ? "Ask something or run the agent once, and each step shows here as it happens." : "Ask something, and the answer shows here as it is written."}</p>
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
              {/* Keyed by run: a step opened, a copy made or the trace folded belong to the run they were on. */}
              <RunView key={`view-${run.id}`} run={run} tools={tools} staff={staff} onStopPlan={role === "viewer" ? undefined : (planId) => void stopPlan(planId)}
                answerBack={run.mine && finishedRunStates.has(run.state) && agents.find((entry) => entry.id === run.agentId)?.canAsk
                  ? <AnswerBack run={run} csrfToken={csrfToken} onStarted={(started) => { setRun(started); follow(started.id); void readHistory(started.agentId); }} />
                  : null}
                actions={sendable && (sent
                  ? <span className="agents-quiet" role="status">Sent to the owner</span>
                  : <Button variant="ghost" busy={sending} onClick={() => void sendToOwner()}>Send to the owner</Button>)} />
              {/* Keyed by run: an open "Wrong" belongs to the run it was opened on. */}
              {finishedRunStates.has(run.state) && run.kind !== "index" && <Feedback key={`feedback-${run.id}`} run={run} csrfToken={csrfToken}
                canAddQuestion={Boolean(run.question) && run.kind !== "eval" && Boolean(agents.find((entry) => entry.id === run.agentId)?.canEdit)}
                onGiven={(feedback) => setRun((current) => (current ? { ...current, feedback } : current))} />}
              {run.proposals.some((proposal) => !proposal.flags?.sentBy) && (
                <div className="agents-cards__list">
                  {run.proposals.filter((proposal) => !proposal.flags?.sentBy).map((proposal) => <ProposalCard key={proposal.id} proposal={proposal} csrfToken={csrfToken} role={role} onStage={onStage} onDecided={decided} />)}
                </div>
              )}
            </>}
      </Panel>

      <Panel className="agents-history" title={staff ? "Earlier runs" : "Your earlier questions"} count={history?.length}>
        <div className="agents-history__filters">
          {staff && <Field label="Kind"><Select value={group} onValueChange={setGroup} options={runGroups.map((entry) => ({ value: entry.value, label: entry.label }))} /></Field>}
          <Field label="Words in the question"><TextInput type="search" value={words} maxLength={200} onValueChange={setWords} placeholder="disk, backup, Jellyfin" /></Field>
        </div>
        {historyFailed && <Notice tone="warning" live title="The earlier runs could not be read" action={<Button onClick={() => void readHistory(agent.id)}>Try again</Button>}>{history ? "The list below is as it was last read." : undefined}</Notice>}
        <Table caption={staff ? `Runs of ${agent.name}` : `Your questions to ${agent.name}`} columns={columns} rows={history ?? []} rowKey={(entry) => entry.id}
          rowStatus={(entry) => (runState(entry.state).status === "danger" ? "danger" : undefined)}
          empty={history === null ? (historyFailed ? "Not read." : "Reading the runs…") : group !== "all" || searched ? "No run like that." : staff ? "No runs yet." : "You have not asked it anything yet."} />
        {more && <Button variant="ghost" busy={readingOlder} onClick={() => void readOlder(agent.id)}>Show older</Button>}
      </Panel>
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
