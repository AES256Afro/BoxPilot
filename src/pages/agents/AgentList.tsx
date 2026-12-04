import { useEffect, useRef, useState } from "react";
import { relativeTime } from "../../home/format";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { Button, EmptyState, Field, Notice, Panel, Select, Sheet, StatusChip, Table, Tag, Textarea, type TableColumn } from "../../ui";
import { agentsApi, type AboutTarget, type AgentSummary, type CloudState, type Glance, type Overview, type Proposal, type ZulipState } from "./api";
import type { RunnerWait } from "./setup";
import { agentState, digestMissed, duration, errorText, mayAsk, runState, sendKeyHint, triggerWords } from "./format";
import { CardGroup, groupCards } from "./CardGroup";
import { ProposalCard } from "./ProposalCard";
import { AnswerText } from "./Trace";
import { PausedNotice, isHeld } from "./Paused";
import { ConfirmSheet } from "./Confirm";
import { RunStrip } from "./LimitUse";

/*
 * The Agents tab (M37): every agent with what it is doing, how it starts, how its last run went and
 * how much of today's budget it has used; two actions a row, Ask and Pause (which asks for how long;
 * Resume once it is paused), its name opening Build. Ask opens a question box for that agent on this
 * tab (2026-12-03): the question starts the run and the Ask tab opens on it, following it live; and the cards agents left,
 * each step staged at its own tier by a person. The latest digest leads when there is one, and the
 * cards lead the table while any wait (M48.7): they are what a person comes here to act on.
 */

export interface AgentListProps {
  overview: Overview;
  proposals: Proposal[] | null;
  glance: Glance | null;
  csrfToken: string;
  role: string;
  now: number;
  onOpen: (agentId: string, tab: "build" | "test" | "evaluation", runId?: string, question?: string) => void;
  onNew: () => void;
  onPause: (agent: AgentSummary, until: string | null) => void;
  onResume: (agent: AgentSummary) => void;
  onStage: (operation: PendingOperation) => void;
  onProposalDecided: (proposal: Proposal) => void;
  onTurnOn: (() => void) | null;
  /** Opens the Usage tab, where the team chat and Claude are set up. */
  onUsage?: () => void;
  /** Set while Agents are on and the runner is not answering: why runs wait, and the owner's step. */
  runnerWait?: RunnerWait | null;
  /** The card a link named (?card=, M108): opened, scrolled to and marked; said when it no longer waits. */
  focusCard?: string | null;
  /** The named card was shown, or said to be gone: the address stops naming it. */
  onFocusSeen?: () => void;
  /** M67.2: a limit raised from a card, in words for the page to say. */
  onRaised?: (words: string) => void;
  /** M67.2: an agent never set up was deleted from its row. */
  onDeleted?: (agent: AgentSummary) => void;
}

export function AgentList({ overview, proposals, glance, csrfToken, role, now, onOpen, onNew, onPause, onResume, onStage, onProposalDecided, onTurnOn, onUsage, runnerWait = null, focusCard = null, onFocusSeen, onRaised, onDeleted }: AgentListProps) {
  const { agents, module, can } = overview;
  const waiting = overview.queue.queued;
  /** An agent's status, said as the runner being down when that is why it waits. */
  const stateOf = (agent: AgentSummary) => (agent.status === "queued" && runnerWait ? { status: "warning" as const, label: "waiting for the runner" } : agentState(agent.status));
  const staff = role === "owner" || role === "operator";
  const paused = agents.filter((agent) => agent.paused).length;
  const scheduled = agents.filter((agent) => agent.triggers.schedule).length;
  const open = (proposals ?? []).filter((proposal) => proposal.state === "open");
  // The agent whose Pause was pressed: its sheet asks for how long.
  const [pausing, setPausing] = useState<AgentSummary | null>(null);
  const pause = (until: string | null) => { if (pausing) onPause(pausing, until); setPausing(null); };
  // The agent whose Ask was pressed: its sheet takes the question.
  const [asking, setAsking] = useState<AgentSummary | null>(null);
  // M107: what the question is about, when it was opened from the digest or a card.
  const [about, setAbout] = useState<{ target: AboutTarget; title: string } | null>(null);
  const askable = agents.filter(mayAsk);
  /** Asks about something: the agent it came from when it takes questions, else Tech Support, else the first that does. */
  const askAbout = (target: AboutTarget, title: string, fromAgentId: string | null) => {
    const pick = askable.find((agent) => agent.id === fromAgentId) ?? askable.find((agent) => agent.template === "it-support") ?? askable[0];
    if (!pick) return;
    setAbout({ target, title });
    setAsking(pick);
  };
  const closeAsk = () => { setAsking(null); setAbout(null); };
  // M67.2: the agent never set up whose Delete was pressed: its dialog asks first.
  const [deleting, setDeleting] = useState<AgentSummary | null>(null);
  // The newest three cards lead the tab; the rest wait behind one button (audit design 1.1).
  const [allCards, setAllCards] = useState(false);

  const columns: Array<TableColumn<AgentSummary>> = [
    {
      id: "agent", header: "Agent", label: "", className: "agents-agent-cell", sortValue: (agent) => agent.name, cell: (agent) => (
        <span className="agents-name">
          <button type="button" className="agents-link" onClick={() => onOpen(agent.id, agent.canEdit ? "build" : "test")}>{agent.name}</button>
          <span className="agents-name__purpose">{agent.purpose}</span>
        </span>
      ),
    },
    {
      id: "status", header: "Status", className: "agents-status-cell", sortValue: (agent) => agent.status, cell: (agent) => {
        const state = stateOf(agent);
        return (
          <span className="agents-last">
            <StatusChip status={state.status}>{agent.paused && agent.pausedUntil ? `paused until ${new Date(agent.pausedUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}` : state.label}</StatusChip>
            {agent.week && <WeekLine agent={agent} onOpen={onOpen} />}
            {/* M40: its evaluation's latest score, flagged when it dropped; M48.7: a press opens the evaluation. */}
            {agent.accuracy?.dropped && (
              <button type="button" className="agents-chip-link" onClick={() => onOpen(agent.id, "evaluation")} aria-label={`Open the evaluation of ${agent.name}: accuracy down to ${Math.round(agent.accuracy.score * 100)}%`}>
                <StatusChip status="warning">accuracy down to {Math.round(agent.accuracy.score * 100)}%</StatusChip>
              </button>
            )}
          </span>
        );
      },
    },
    // Each part kept whole, so a line breaks between them and never starts with "·" (audit V1.4).
    { id: "starts", header: "Starts", hideOnPhone: true, className: "agents-starts-cell", cell: (agent) => <Parts className="agents-dim" parts={[...triggerWords(agent).split(" · "), ...(agent.waitsForQuietHours ? ["quiet hours"] : [])]} /> },
    {
      // The last run opens on a press (audit QoL 1.1), and its last fourteen runs of work sit under it (M67.2).
      id: "last", header: "Last run", sortValue: (agent) => agent.lastRun?.finishedAt ?? "", cell: (agent) => (agent.lastRun
        ? (
          <span className="agents-last agents-last--runs">
            <button type="button" className="agents-chip-link" onClick={() => onOpen(agent.id, "test", agent.lastRun!.id)} aria-label={`Open ${agent.name}'s last run: ${runState(agent.lastRun.state).label}, ${relativeTime(agent.lastRun.finishedAt, now) ?? ""}`}>
              <StatusChip status={runState(agent.lastRun.state).status}>{runState(agent.lastRun.state).label}</StatusChip>
            </button>
            <span className="agents-dim">{relativeTime(agent.lastRun.finishedAt, now) ?? ""}</span>
            <RunStrip agent={agent} onOpen={() => onOpen(agent.id, "test")} />
          </span>
        )
        : <span className="agents-dim">never</span>),
    },
    {
      id: "today", header: "Today", hideOnPhone: true, cell: (agent) => (
        // Two lines: on one, the column was a fifth of the table and pushed the row's buttons out of sight at 1280 px.
        <span className="agents-mono agents-today-cell"><span>{agent.budgetToday.runsUsed} of {agent.budgetToday.runsPerDay} runs</span><span>{duration(agent.budgetToday.modelSecondsUsed)} of {duration(agent.budgetToday.modelSecondsPerDay)}</span></span>
      ),
    },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "", className: "agents-actions-cell", cell: (agent) => (
        <span className="agents-actions">
          {/* Ask is the row's action; Pause is the quieter one (audit design 1.2). */}
          {mayAsk(agent) && <Button onClick={() => { setAbout(null); setAsking(agent); }} aria-haspopup="dialog" aria-label={`Ask ${agent.name}`}>Ask</Button>}
          {can.pause && (agent.paused
            ? <Button onClick={() => onResume(agent)} aria-label={`Resume ${agent.name}`}>Resume</Button>
            : <Button variant="ghost" onClick={() => setPausing(agent)} aria-haspopup="dialog" aria-label={`Pause ${agent.name}`}>Pause</Button>)}
          {/* M67.2: made and never changed or run, so nothing of it is lost; the server sends this only to who may delete it. */}
          {agent.neverSetUp && <Button variant="ghost" onClick={() => setDeleting(agent)} aria-haspopup="dialog" aria-label={`Delete ${agent.name}`}>Delete</Button>}
        </span>
      ),
    },
  ];

  // Cards "Mark all done" could not change: said above the list, where they still are.
  const [cardsRefused, setCardsRefused] = useState(0);
  const openRun = (agentId: string, runId: string) => onOpen(agentId, "test", runId);

  const askCard = (proposal: Proposal) => askAbout({ proposalId: proposal.id }, `${proposal.agentName}'s card: ${proposal.title}`, proposal.agentId);
  const groups = groupCards(open);
  const shownGroups = 3;
  // A card a link named (M108): its group is shown even past the newest three, once; gone, that is said.
  const focusAt = focusCard ? groups.findIndex((group) => group.cards.some((card) => card.id === focusCard)) : -1;
  const [focusGone, setFocusGone] = useState(false);
  // Once, when the cards are first read: a card decided afterwards is not "no longer waits" news.
  const focusHandled = useRef(false);
  useEffect(() => {
    if (!focusCard || proposals === null || focusHandled.current) return;
    focusHandled.current = true;
    if (focusAt >= shownGroups) setAllCards(true);
    if (focusAt < 0) setFocusGone(true);
    onFocusSeen?.();
  }, [focusCard, proposals, focusAt, onFocusSeen]);
  const cardsPanel = staff && (
    <Panel className="agents-cards" title="Cards waiting" count={proposals ? { status: open.length ? "warning" : "good", label: String(open.length) } : undefined}
      meta={open.length ? "each step is staged at its own tier" : undefined} padded={open.length === 0}>
      {proposals === null
        ? <p className="agents-quiet">Reading…</p>
        : open.length === 0
          ? <p className="agents-quiet">No cards. When an agent finds something a registered operation fixes, it leaves a card here; nothing runs until you stage and approve it.</p>
          : (
            <div className="agents-cards__list">
              {focusGone && <Notice tone="info" live onDismiss={() => setFocusGone(false)}>The card the link named no longer waits: it was decided, or it lapsed.</Notice>}
              {cardsRefused > 0 && (
                <Notice tone="danger" live>
                  {cardsRefused === 1 ? "1 card could not be marked done. It is" : `${cardsRefused} cards could not be marked done. They are`} still here. Try again.
                </Notice>
              )}
              {/* Cards that say the same thing share one head; a plan is always its own card. */}
              {groups.slice(0, allCards ? groups.length : shownGroups).map((group) => (group.cards.length > 1
                ? <CardGroup key={group.key} cards={group.cards} csrfToken={csrfToken} role={role} now={now} onStage={onStage} onDecided={onProposalDecided} onOpenRun={openRun} onAskAbout={askable.length ? askCard : undefined} onAllDone={setCardsRefused} focusId={focusCard} onRaised={onRaised} />
                : <ProposalCard key={group.key} proposal={group.cards[0]} csrfToken={csrfToken} role={role} now={now} onStage={onStage} onDecided={onProposalDecided} onOpenRun={openRun} onAskAbout={askable.length ? askCard : undefined} focused={group.cards[0].id === focusCard} onRaised={onRaised} />))}
              {groups.length > shownGroups && (
                <Button variant="ghost" aria-expanded={allCards} onClick={() => setAllCards(!allCards)}>
                  {allCards ? "Show the newest three" : `Show all ${open.length} cards`}
                </Button>
              )}
            </div>
          )}
    </Panel>
  );

  return (
    <div className="agents-tab">
      {!module.enabled && (
        <Notice tone="info" title="Agents are off" action={onTurnOn ? <Button variant="primary" onClick={onTurnOn}>Turn Agents on</Button> : undefined}>
          {staff ? "Nothing runs and no model is loaded. Agents can be built and tested once they are on; each change stays a version you can roll back." : "Nothing runs and no model is loaded until the owner turns them on."}
        </Notice>
      )}

      {runnerWait && waiting > 0 && (
        <Notice tone="warning" title={runnerWait.words} action={runnerWait.action ?? undefined}>
          <b>{waiting}</b> {waiting === 1 ? "run waits" : "runs wait"}, and {waiting === 1 ? "it starts" : "they start"} as soon as the runner does.
        </Notice>
      )}

      {glance?.digest && (
        <Panel className="agents-digest" title="Latest digest" padded
          meta={<>{glance.digest.agentName} · {relativeTime(glance.digest.at, now) ?? ""}{glance.digest.state === "degraded" && <>{" "}<Tag tone="warning">Facts only</Tag></>}</>}
          actions={<>
            {askable.length > 0 && <Button variant="ghost" aria-haspopup="dialog" onClick={() => askAbout({ runId: glance.digest!.runId }, `${glance.digest!.agentName}'s digest`, glance.digest!.agentId)}>Ask about this</Button>}
            <Button variant="ghost" onClick={() => onOpen(glance.digest!.agentId, "test", glance.digest!.runId)}>Open the run</Button>
          </>}>
          {/* A run without the model's words is not the digest it looks like: said here, with why on the run. */}
          {glance.digest.state === "degraded" && <p className="agents-quiet">The model has not finished a digest yet, so this is what its tools found. Open the run to see why.</p>}
          {glance.digest.missed && (
            <p className="agents-quiet">
              {digestMissed(glance.digest.missed, relativeTime(glance.digest.missed.at, now))}{" "}
              <Button variant="ghost" onClick={() => onOpen(glance.digest!.agentId, "test", glance.digest!.missed!.runId)}>Open that run</Button>
            </p>
          )}
          <AnswerText text={glance.digest.excerpt} />
        </Panel>
      )}

      {open.length > 0 && cardsPanel}

      <Panel
        className="agents-list"
        title="Agents"
        count={agents.length}
        meta={agents.length ? <><b>{paused}</b> paused · <b>{scheduled}</b> on a schedule · <b>{overview.queue.running}</b> running · <b>{overview.queue.queued}</b> waiting</> : undefined}
        actions={can.create ? <Button variant="primary" onClick={onNew}>New agent</Button> : undefined}
      >
        <Table
          caption="Agents on this server"
          columns={columns}
          rows={agents}
          rowKey={(agent) => agent.id}
          rowStatus={(agent) => (agent.lastRun && runState(agent.lastRun.state).status === "danger" ? "danger" : undefined)}
          empty={<EmptyState title="No agents yet" action={can.create ? <Button variant="primary" onClick={onNew}>Start from a template</Button> : undefined}>
            {can.create ? "Start from the Server Keeper, Tech Support, the Documentation Writer or one of the watchers, or from a blank page." : "None take your questions yet."}
          </EmptyState>}
        />
      </Panel>

      {open.length === 0 && cardsPanel}

      {staff && <Connections onUsage={onUsage} />}

      {asking && <AskSheet agent={agents.find((agent) => agent.id === asking.id) ?? asking} module={module} staff={staff} owner={role === "owner"} canPause={can.pause} csrfToken={csrfToken} onClose={closeAsk}
        about={about} choices={about ? askable : undefined} onPick={setAsking}
        onResume={() => onResume(agents.find((agent) => agent.id === asking.id) ?? asking)}
        onConsole={(question) => { const id = asking.id; closeAsk(); onOpen(id, "test", undefined, question); }}
        onStarted={(runId, agentId) => { closeAsk(); onOpen(agentId, "test", runId); }} />}

      {deleting && (
        <ConfirmSheet failed="It could not be deleted" onClose={() => setDeleting(null)} confirmation={{
          title: `Delete ${deleting.name}?`,
          body: "It was made and never changed or run, so there is no work of its to lose. This cannot be undone.",
          confirmLabel: "Delete",
          onConfirm: async () => { await agentsApi.remove(csrfToken, deleting.id); onDeleted?.(deleting); },
        }} />
      )}

      {pausing && (
        <Sheet side="center" size="sm" kicker="Agents" title={`Pause ${pausing.name}`} onClose={() => setPausing(null)}
          footer={<><Button variant="ghost" onClick={() => setPausing(null)}>Cancel</Button><Button onClick={() => pause("tomorrow")}>Until tomorrow</Button><Button variant="primary" onClick={() => pause(null)}>Until I resume</Button></>}>
          <p>Nothing new starts while it is paused, and a run in progress is stopped. Until tomorrow means 07:00 in the morning.</p>
        </Sheet>
      )}
    </div>
  );
}

/**
 * Words joined with " · " that wrap only between parts (audit V1.4): each part is kept whole, and
 * the space after its separator sits outside it, where a line may break.
 */
function Parts({ parts, className }: { parts: string[]; className?: string }) {
  return (
    <span className={className}>
      {parts.map((part, index) => <span key={index}>{index > 0 && " "}<span className="agents-part">{part}{index < parts.length - 1 ? " ·" : ""}</span></span>)}
    </span>
  );
}

/** "This week: 6 answered · 2 facts only · 1 failed", and the accuracy when it was measured (audit Q3.1). */
function WeekLine({ agent, onOpen }: { agent: AgentSummary; onOpen: AgentListProps["onOpen"] }) {
  const week = agent.week!;
  const total = week.answered + week.factsOnly + week.failed;
  const parts = total ? [`${week.answered} answered`, ...(week.factsOnly ? [`${week.factsOnly} facts only`] : []), ...(week.failed ? [`${week.failed} failed`] : [])] : ["no runs"];
  return (
    <span className="agents-dim agents-week">
      <Parts parts={[`This week: ${parts[0]}`, ...parts.slice(1)]} />
      {agent.accuracy && !agent.accuracy.dropped && <>
        {" "}<button type="button" className="agents-link" onClick={() => onOpen(agent.id, "evaluation")} aria-label={`Open the evaluation of ${agent.name}`}>accuracy {Math.round(agent.accuracy.score * 100)}%</button>
      </>}
    </span>
  );
}

/** The team chat and Claude in one line each, set up on the Usage tab (audit design 9.1). */
function Connections({ onUsage }: { onUsage?: () => void }) {
  const [zulip, setZulip] = useState<ZulipState | null>(null);
  const [cloud, setCloud] = useState<CloudState | null>(null);
  useEffect(() => {
    let live = true;
    agentsApi.zulip().then((value) => { if (live) setZulip(value); }, () => undefined);
    agentsApi.cloud().then((value) => { if (live) setCloud(value); }, () => undefined);
    return () => { live = false; };
  }, []);
  if (!zulip && !cloud) return null;
  const dollars = (value: number) => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
  return (
    <p className="agents-connections agents-dim">
      {zulip && <span>Team chat: {zulip.connected ? `connected, ${zulip.counts.sent ?? 0} posted` : zulip.app?.installed ? "installed, not connected" : "not set up"}</span>}
      {cloud && <span>Claude: {cloud.connected ? (cloud.spentUsd !== null ? `${dollars(cloud.spentUsd)} of ${cloud.capUsd ? dollars(cloud.capUsd) : "no cap"} this month` : "connected") : "not connected"}</span>}
      {onUsage && <button type="button" className="agents-link" onClick={onUsage}>Set up on the Usage tab</button>}
    </p>
  );
}

/**
 * One question to one agent, from its row. An agent that takes questions is asked; one that does
 * not (its owner or an operator may still try it) runs its routine with the question as the request,
 * as the console's Run once does. Ctrl+Enter or Cmd+Enter sends, as Enter makes a new line.
 */
/** What a question from the ask sheet is about (M107), and its name as the sheet shows it. */
interface AskAboutTarget { target: AboutTarget; title: string }

function AskSheet({ agent, module, staff, owner, canPause, csrfToken, about = null, choices, onPick, onClose, onResume, onConsole, onStarted }: {
  agent: AgentSummary; module: Overview["module"]; staff: boolean; owner: boolean; canPause: boolean; csrfToken: string;
  about?: AskAboutTarget | null; choices?: AgentSummary[]; onPick?: (agent: AgentSummary) => void;
  onClose: () => void; onResume: () => void; onConsole: (question: string) => void; onStarted: (runId: string, agentId: string) => void;
}) {
  // A paused agent, or all of them, is said here with the resume, as the console says it (M48.7).
  const disabled = isHeld(module, agent);
  const tabName = staff ? "Test" : "Ask";
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const text = question.trim();
  const send = async () => {
    if (!text || busy || disabled) return;
    setBusy(true);
    try {
      const started = agent.canAsk ? await agentsApi.ask(csrfToken, agent.id, text, about?.target) : await agentsApi.test(csrfToken, agent.id, text, about?.target);
      onStarted(started.id, agent.id);
    } catch (requestError) {
      setError(errorText(requestError, "The question could not be sent"));
      setBusy(false);
    }
  };
  return (
    <Sheet side="center" size="sm" kicker={about ? "Ask about this" : "Ask"} title={about ? about.title : agent.name} onClose={onClose} onSubmit={() => void send()}
      footer={<>{!about && <Button variant="ghost" onClick={() => onConsole(question)}>Open the {tabName} tab</Button>}<Button type="submit" variant="primary" disabled={!text || busy || disabled}>{busy ? "Sending…" : "Ask"}</Button></>}>
      {about && (choices?.length ?? 0) > 1 && onPick
        ? <Field label="Ask"><Select value={agent.id} onValueChange={(id) => { const next = choices?.find((entry) => entry.id === id); if (next) onPick(next); }} options={(choices ?? []).map((entry) => ({ value: entry.id, label: entry.name }))} /></Field>
        : about && <p className="agents-quiet">Asks {agent.name}, which reads it with your question.</p>}
      {!about && agent.purpose && <p className="agents-quiet">{agent.purpose}</p>}
      {disabled && <PausedNotice module={module} agent={agent} what="a question" canPause={canPause} owner={owner} onResumeAgent={onResume} />}
      {error && <Notice tone="danger" live>{error}</Notice>}
      <Field label="Question" hint={`${sendKeyHint()}The answer opens on the ${tabName} tab as it is written.`}>
        <Textarea rows={4} maxLength={2000} value={question} onValueChange={(next) => { setQuestion(next); setError(null); }}
          onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } }} />
      </Field>
    </Sheet>
  );
}
