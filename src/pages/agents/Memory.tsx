import { useCallback, useEffect, useRef, useState } from "react";
import { relativeTime } from "../../home/format";
import { Button, EmptyState, Field, KeyValue, Notice, Panel, Select, Sheet, StatusChip, Table, Tag, TextInput, Textarea, type TableColumn } from "../../ui";
import { agentsApi, type AgentSummary, type Example, type Examples, type Finding, type Memory as MemoryState, type MemoryNote, type ToolInfo } from "./api";
import { ConfirmSheet, type Confirmation } from "./Confirm";
import { ExportSheet } from "./ExportSheet";
import { errorText, fileStem, notesMarkdown, toolTitle } from "./format";
import { Prose } from "./Prose";

/*
 * What an agent remembers (M37), by tier: the facts it learned (pinned first), what other agents
 * share with it, what its past runs found, and the conversation with the person looking. The owner
 * (or whoever made the agent) edits a fact - its words, how long it stays fresh, pinned, shared - and
 * makes it forget a fact, a run or the conversation. Forgetting deletes it and its embedding.
 *
 * M44: the findings it shared with the other agents, and theirs it can use, each with its age and
 * how long it stays fresh. A finding it shared can be forgotten; the switches are on the Build tab.
 *
 * M46: the example book - the requests whose plans a person approved, and the template's own - that
 * the planner is shown the nearest few of before each plan. One can be forgotten; the owner exports
 * the book as training data (docs/TRAINING.md), with this house's names replaced.
 *
 * M48.7: forgetting asks first, since it cannot be undone; tools are named by their titles; the
 * exports are one dialog that saves each file from the page.
 */

export interface MemoryProps {
  agents: AgentSummary[];
  agentId: string | null;
  csrfToken: string;
  role: string;
  now: number;
  /** The tool catalog, so a fact's or an example's tools are named by their titles. */
  tools?: ToolInfo[] | null;
  onSelectAgent: (agentId: string) => void;
  /** Opens an agent's Build tab, where sharing and using findings are switched; absent when this person has no Build tab. */
  onOpenBuild?: (agentId: string) => void;
  /** Starts the Documentation Writer's pages now and opens the run. */
  onWritePages?: (agentId: string) => void;
}

export function Memory({ agents, agentId, csrfToken, role, now, tools = null, onSelectAgent, onOpenBuild, onWritePages }: MemoryProps) {
  const usable = agents.filter((agent) => agent.canEdit);
  const agent = usable.find((entry) => entry.id === agentId) ?? usable[0] ?? null;
  const [state, setState] = useState<MemoryState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<MemoryNote | null>(null);
  // A save of the fact being edited: out, and why it failed, said in its sheet rather than behind it.
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [exporting, setExporting] = useState(false);
  // The example book arrives apart from the rest, and an older server has none to give.
  const [examples, setExamples] = useState<Examples | null>(null);
  const [draft, setDraft] = useState({ title: "", body: "", freshDays: "" });
  const currentId = agent?.id ?? null;

  // The agent on show: what arrives for the one chosen before is not drawn under this one's name.
  const shown = useRef(currentId);
  const read = useCallback(async (id: string) => {
    try {
      const next = await agentsApi.memory(id);
      if (shown.current === id) { setState(next); setError(null); }
    } catch (requestError) { if (shown.current === id) setError(errorText(requestError, "What it remembers could not be read")); }
    try {
      const book = await agentsApi.examples(id);
      if (shown.current === id) setExamples(book);
    } catch { if (shown.current === id) setExamples(null); }
  }, []);
  useEffect(() => { shown.current = currentId; setState(null); setExamples(null); if (currentId) void read(currentId); }, [currentId, read]);

  if (!agent) return <Panel title="Memory" padded><EmptyState title="No agent to look at">Memory is for the agents you may change.</EmptyState></Panel>;
  if (!state) {
    return error
      ? <Notice tone="danger" live title="What it remembers could not be read" action={<Button onClick={() => void read(agent.id)}>Try again</Button>}>{error}</Notice>
      : <Panel title="Facts it learned" padded><p className="agents-quiet">Reading…</p></Panel>;
  }

  const act = async (work: () => Promise<unknown>, done: string) => {
    try { await work(); setNotice(done); setError(null); await read(agent.id); } catch (requestError) { setError(errorText(requestError, "That did not work")); }
  };
  /** Forgetting asks first: what goes, in a sentence; the work runs when confirmed, its error shown in the dialog. */
  const forget = (title: string, body: string, work: () => Promise<unknown>, done: string) => setConfirm({
    kicker: agent.name, title, body, confirmLabel: "Forget",
    onConfirm: async () => { await work(); setNotice(done); setError(null); await read(agent.id); },
  });
  const saveEdit = async (note: MemoryNote) => {
    if (editBusy) return;
    setEditBusy(true); setEditError(null);
    try {
      // Only what changed (sweep 4): new words are the person's own, and clear a flagged fact's flag; its own words sent back unchanged must not.
      await agentsApi.editMemory(csrfToken, agent.id, note.id, {
        ...(draft.title !== note.title ? { title: draft.title } : {}),
        ...(draft.body !== note.body ? { body: draft.body } : {}),
        ...(draft.freshDays === "always" ? { freshDays: null } : draft.freshDays ? { freshDays: Number(draft.freshDays) } : {}),
      });
      setEditing(null);
      setNotice("The fact is changed. Search finds the new wording after the next quiet hours.");
      setError(null);
      await read(agent.id);
    } catch (requestError) {
      setEditError(errorText(requestError, "The server did not say why"));
    } finally {
      setEditBusy(false);
    }
  };
  const openEdit = (note: MemoryNote) => { setEditing(note); setEditError(null); setDraft({ title: note.title, body: note.body, freshDays: "" }); };
  const toolNames = (ids: string[]) => ids.map((id) => toolTitle(tools, id)).join(", ");

  const factColumns: Array<TableColumn<MemoryNote>> = [
    {
      id: "fact", header: "Fact", cell: (note) => (
        <span className="agents-note">
          <span className="agents-note__title">{note.title}{note.pinned && <Tag tone="accent">pinned</Tag>}{note.shared && <Tag tone="info">shared</Tag>}</span>
          <Prose text={note.body} className="agents-note__body" />
          <span className="agents-name__purpose">{note.source?.tools?.length ? `from ${toolNames(note.source.tools)}` : note.source?.by === "agent" ? "written by the agent" : ""}{note.source?.injection ? " · after suspicious tool output" : ""}{note.othersWords ? " · another account's words" : ""}{note.indexed ? " · indexed" : ""}</span>
        </span>
      ),
    },
    { id: "fresh", header: "Fresh", cell: (note) => <StatusChip status={note.stale ? "warning" : "good"}>{note.freshUntil ? (note.stale ? "stale" : "fresh") : "always"}</StatusChip> },
    { id: "updated", header: "Written", hideOnPhone: true, cell: (note) => <span className="agents-dim">{relativeTime(note.updatedAt, now) ?? ""}</span> },
    {
      id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "agents-actions-cell", cell: (note) => (
        <span className="agents-actions">
          <Button variant="ghost" onClick={() => openEdit(note)} aria-label={`Edit the fact ${note.title}`}>Edit</Button>
          {(note.source?.injection || note.othersWords) && <Button variant="ghost" onClick={() => void act(() => agentsApi.editMemory(csrfToken, agent.id, note.id, { trusted: true }), `“${note.title}” is trusted: runs that read it are no longer flagged.`)} aria-label={`Trust the fact ${note.title}`}>Trust</Button>}
          <Button variant="ghost" onClick={() => void act(() => agentsApi.editMemory(csrfToken, agent.id, note.id, { pinned: !note.pinned }), note.pinned ? `“${note.title}” is no longer pinned.` : `“${note.title}” is pinned: recalled first, never dropped.`)} aria-label={`${note.pinned ? "Unpin" : "Pin"} ${note.title}`}>{note.pinned ? "Unpin" : "Pin"}</Button>
          <Button variant="ghost" onClick={() => forget(`Forget “${note.title}”?`, `The fact and its embedding are deleted${note.shared ? ", and the other agents no longer see it" : ""}. ${agent.name} learns it again only if it finds it again. This cannot be undone.`, () => agentsApi.forget(csrfToken, agent.id, "notes", note.id), `Forgot “${note.title}”.`)} aria-label={`Forget the fact ${note.title}`}>Forget</Button>
        </span>
      ),
    },
  ];
  const findings = state.findings ?? { shared: [], usable: [] };
  // How long it stays fresh, short enough to leave the finding's words the room: "for 23 hours more".
  const freshWords = (finding: Finding) => {
    const when = relativeTime(finding.freshUntil, now);
    if (!when) return null;
    return finding.stale ? `went stale ${when}` : `for ${when.replace(/^in /, "")} more`;
  };
  const findingColumns = (own: boolean): Array<TableColumn<Finding>> => [
    {
      id: "finding", header: "Finding", cell: (finding) => (
        <span className="agents-note">
          <span className="agents-note__title">{finding.title}{finding.kind === "routine" ? <Tag tone="info">routine run</Tag> : <Tag tone="neutral">answer</Tag>}{finding.unsure && <Tag tone="warning">not sure</Tag>}{finding.partial && <Tag tone="warning">cut short</Tag>}</span>
          <Prose text={finding.body} className="agents-note__body" />
          {!own && <span className="agents-name__purpose">from {finding.from}</span>}
        </span>
      ),
    },
    { id: "age", header: "Found", hideOnPhone: true, cell: (finding) => <span className="agents-dim">{relativeTime(finding.updatedAt, now) ?? ""}</span> },
    {
      id: "fresh", header: "Fresh", cell: (finding) => (
        <span className="agents-last">
          <StatusChip status={finding.stale ? "warning" : "good"}>{finding.stale ? "stale" : "fresh"}</StatusChip>
          {freshWords(finding) && <span className="agents-dim">{freshWords(finding)}</span>}
        </span>
      ),
    },
    ...(own ? [{
      id: "forget", header: <span className="ui-visually-hidden">Forget</span>, label: "Actions", className: "agents-actions-cell", cell: (finding: Finding) => (
        <Button variant="ghost" onClick={() => forget(`Forget “${finding.title}”?`, `The finding is deleted and the other agents no longer see it; a run that would have used it looks for itself. ${agent.name} shares it again after its next routine run finds the same. This cannot be undone.`, () => agentsApi.forget(csrfToken, agent.id, "notes", finding.id), "Forgot that finding; the other agents no longer see it.")} aria-label={`Forget the finding ${finding.title}`}>Forget</Button>
      ),
    }] : []),
  ];
  const episodeColumns: Array<TableColumn<MemoryState["episodes"][number]>> = [
    { id: "text", header: "What the run found", cell: (episode) => <span className="agents-note"><span className="agents-note__body">{episode.text}</span></span> },
    { id: "when", header: "When", hideOnPhone: true, cell: (episode) => <span className="agents-dim">{relativeTime(episode.createdAt, now) ?? ""}</span> },
    { id: "forget", header: <span className="ui-visually-hidden">Forget</span>, label: "Actions", className: "agents-actions-cell", cell: (episode) => <Button variant="ghost" onClick={() => forget("Forget what this run found?", `The line and its embedding are deleted, so later runs no longer recall it. The run itself stays in the history on the Test tab. This cannot be undone.`, () => agentsApi.forget(csrfToken, agent.id, "episodes", episode.id), "Forgot that run.")} aria-label="Forget this run">Forget</Button> },
  ];

  const signalWords: Record<Example["signal"], string> = { seed: "from the template", "card-staged": "a card you staged", "thumbs-up": "a thumbs up", "finding-kept": "an answer kept as a finding", "eval-passed": "an evaluation question answered right" };
  const exampleColumns: Array<TableColumn<Example>> = [
    {
      id: "request", header: "Request", cell: (example) => (
        <span className="agents-note">
          <span className="agents-note__title">{example.request}{example.seed && <Tag tone="neutral">template</Tag>}</span>
          <span className="agents-name__purpose">{example.tools.length ? `plans ${toolNames(example.tools)}` : "plans no tool"}{example.embedded ? " · indexed" : ""}</span>
        </span>
      ),
    },
    { id: "signal", header: "Kept after", hideOnPhone: true, cell: (example) => <span className="agents-dim">{signalWords[example.signal] ?? example.signal}</span> },
    { id: "when", header: "When", hideOnPhone: true, cell: (example) => <span className="agents-dim">{example.seed ? "" : relativeTime(example.createdAt, now) ?? ""}</span> },
    { id: "forget", header: <span className="ui-visually-hidden">Forget</span>, label: "Actions", className: "agents-actions-cell", cell: (example) => <Button variant="ghost" onClick={() => forget("Forget this example?", `The planner is no longer shown it${example.seed ? ", though the template's own examples come back when the agent is made again" : ""}. It leaves the training export too. This cannot be undone.`, () => agentsApi.forgetExample(csrfToken, agent.id, example.id), "Forgot that example; the planner is no longer shown it.")} aria-label={`Forget the example ${example.request}`}>Forget</Button> },
  ];

  const teamButton = onOpenBuild ? <Button onClick={() => onOpenBuild(agent.id)}>Open its Build tab</Button> : undefined;

  return (
    <div className="agents-tab agents-memory">
      {error && <Notice tone="danger" live onDismiss={() => setError(null)}>{error}</Notice>}
      {notice && <Notice tone="success" live onDismiss={() => setNotice(null)}>{notice}</Notice>}

      <Panel className="agents-memory-search" title="How it recalls" padded
        actions={<Select aria-label="Whose memory" value={agent.id} onValueChange={onSelectAgent} options={usable.map((entry) => ({ value: entry.id, label: entry.name }))} />}>
        {!state.settings.enabled && <Notice tone="info">{agent.name} keeps no notes; it still remembers its runs and the conversation with each person when those are on.</Notice>}
        <KeyValue layout="columns" items={[
          { id: "how", label: "Search", value: state.search.byMeaning ? "by meaning and by words" : "by words", status: state.search.byMeaning ? "good" : "neutral" },
          { id: "model", label: "Embeddings from", value: state.search.model, mono: true },
          { id: "indexed", label: "Indexed", value: String(state.search.vectors), mono: true },
          { id: "pending", label: "Waiting for quiet hours", value: String(state.search.pending), mono: true, status: state.search.pending ? "neutral" : "good" },
          { id: "shared", label: "Its facts shared", value: state.settings.share ? "yes" : "no", mono: true },
          { id: "shares-findings", label: "Shares its findings", value: state.settings.shareFindings === false ? "no" : "yes", mono: true },
          { id: "uses-findings", label: "Uses others' findings", value: state.settings.useFindings === false ? "no" : "yes", mono: true },
          { id: "threads", label: "Conversations", value: state.settings.threads ? `${state.settings.turns} turns, then a summary` : "not kept", mono: true },
        ]} />
        {role === "owner" && state.search.byMeaning && state.search.pending > 0 && <Button onClick={() => void act(() => agentsApi.reindex(csrfToken), "Indexing is queued; it runs when the runner is free.")}>Index now</Button>}
      </Panel>

      <Panel className="agents-facts" title="Facts it learned" count={state.facts.length} meta={`at most ${state.settings.maxNotes}`} footer="Pinned facts are never dropped."
        actions={state.facts.length ? <Button variant="ghost" onClick={() => downloadNotes(agent.name, state.facts, new Date(now))} aria-label={`Download the facts ${agent.name} learned as Markdown`}>Download as Markdown</Button> : undefined}>
        <Table caption={`Facts ${agent.name} learned`} columns={factColumns} rows={state.facts} rowKey={(note) => note.id}
          rowStatus={(note) => (note.source?.injection ? "warning" : undefined)}
          empty={agent.template === "doc-writer" && onWritePages
            ? <EmptyState title="No pages yet" action={<Button onClick={() => onWritePages(agent.id)}>Write the pages now</Button>}>It writes them once a week, or now if you ask.</EmptyState>
            : <EmptyState title="No facts yet">It writes them as it learns: in quiet hours, or when you ask it to.</EmptyState>} />
      </Panel>

      <Panel className="agents-findings" title="Findings this agent shared" count={findings.shared.length} meta="what its routine runs and checked answers found, for the other agents">
        <Table caption={`Findings ${agent.name} shared`} columns={findingColumns(true)} rows={findings.shared} rowKey={(finding) => finding.id}
          rowStatus={(finding) => (finding.unsure || finding.partial ? "warning" : undefined)}
          empty={<EmptyState title="Nothing shared yet" action={state.settings.shareFindings === false ? teamButton : undefined}>{state.settings.shareFindings === false
            ? `It does not share its findings. That is switched on its Build tab, under Team.`
            : "After its next routine run, or an answer it checks against its tools, what it found is kept here for the other agents."}</EmptyState>} />
      </Panel>

      <Panel className="agents-findings-usable" title="Findings it can use" count={findings.usable.length} meta="the other agents' fresh ones, as far as you may read">
        <Table caption={`Other agents' findings ${agent.name} can use`} columns={findingColumns(false)} rows={findings.usable} rowKey={(finding) => finding.id}
          empty={<EmptyState title="None to use now" action={state.settings.useFindings === false ? teamButton : undefined}>{state.settings.useFindings === false
            ? "It does not use the other agents' findings. That is switched on its Build tab, under Team."
            : "When another agent shares a finding, it shows here until it goes stale."}</EmptyState>} />
      </Panel>

      {state.shared.length > 0 && (
        <Panel className="agents-shared" title="Shared by other agents" count={state.shared.length} meta="as far as its runs may read">
          <Table caption="Facts other agents share" rows={state.shared} rowKey={(note) => note.id}
            rowStatus={(note) => (note.injection ? "warning" : undefined)}
            columns={[
              {
                id: "fact", header: "Fact", cell: (note) => (
                  <span className="agents-note">
                    <span className="agents-note__title">{note.title}</span>
                    <Prose text={note.body} className="agents-note__body" />
                    {(note.injection || note.othersWords) && <span className="agents-name__purpose">{[note.injection ? "after suspicious tool output" : null, note.othersWords ? "another account's words" : null].filter(Boolean).join(" · ")}</span>}
                  </span>
                ),
              },
              { id: "from", header: "From", cell: (note) => note.from },
              { id: "fresh", header: "Fresh", cell: (note) => <StatusChip status={note.stale ? "warning" : "good"}>{note.stale ? "stale" : "fresh"}</StatusChip> },
              {
                // Trust goes to the agent that shared it, for whoever may change that agent (sweep 5).
                id: "actions", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "agents-actions-cell", cell: (note) => (
                  note.canTrust && note.agentId && (note.injection || note.othersWords)
                    ? <Button variant="ghost" onClick={() => void act(() => agentsApi.editMemory(csrfToken, note.agentId as string, note.id, { trusted: true }), `“${note.title}” is trusted: runs that read it are no longer flagged.`)} aria-label={`Trust the shared fact ${note.title}`}>Trust</Button>
                    : null
                ),
              },
            ]} />
        </Panel>
      )}

      <Panel className="agents-episodes" title="What past runs found" count={state.episodes.length}>
        <Table caption={`Past runs ${agent.name} remembers`} columns={episodeColumns} rows={state.episodes} rowKey={(episode) => episode.id}
          empty={<EmptyState title="Nothing yet">Each answered run leaves a line here for later runs to recall.</EmptyState>} />
      </Panel>

      {examples && (
        <Panel className="agents-examples" title="Examples it plans from" count={examples.counts.total}
          meta={<><b>{examples.counts.seeds}</b> from the template · <b>{examples.counts.total - examples.counts.seeds}</b> approved</>} footer="The planner is shown the three nearest the request."
          actions={role === "owner" && examples.counts.total > 0 ? <Button onClick={() => setExporting(true)}>Export training data</Button> : undefined}>
          <Table caption={`Examples ${agent.name} plans from`} columns={exampleColumns} rows={examples.examples} rowKey={(example) => example.id}
            empty={<EmptyState title="No examples yet">Stage a card, give an answer a thumbs up, or let an evaluation question pass: the request and its plan are kept here for the planner.</EmptyState>} />
        </Panel>
      )}

      <Panel className="agents-thread" title="Your conversation with it" padded
        actions={state.thread ? <Button variant="ghost" onClick={() => forget("Forget your conversation?", `${agent.name} forgets what you two have said and starts afresh at your next question. Other people's conversations with it are not touched. This cannot be undone.`, () => agentsApi.forgetThread(csrfToken, agent.id), "It forgot your conversation.")}>Forget the conversation</Button> : undefined}>
        {!state.thread ? <p className="agents-quiet">None yet. Ask it something in the console.</p> : (
          <>
            {state.thread.summary && <p className="agents-dim"><b>Earlier, in short:</b> {state.thread.summary}</p>}
            <ol className="agents-turns">
              {state.thread.turns.map((turn, index) => <li key={index} className="agents-turn" data-role={turn.role}><span className="agents-turn__who">{turn.role === "user" ? "You" : agent.name}</span>{turn.role === "user" ? <span className="agents-turn__text">{turn.text}</span> : <Prose text={turn.text} className="agents-turn__text" />}</li>)}
            </ol>
          </>
        )}
      </Panel>

      {confirm && <ConfirmSheet confirmation={confirm} onClose={() => setConfirm(null)} />}
      {exporting && examples && <ExportSheet agent={agent} counts={examples.counts} onClose={() => setExporting(false)} />}
      {editing && (
        <Sheet kicker={agent.name} title="Edit a fact" onClose={() => setEditing(null)}
          footer={<><Button variant="ghost" onClick={() => setEditing(null)}>Cancel</Button><Button variant="primary" busy={editBusy} onClick={() => void saveEdit(editing)}>Save</Button></>}>
          <div className="agents-password">
            {editError && <Notice tone="danger" live title="The fact was not changed">{editError}</Notice>}
            <Field label="Title"><TextInput value={draft.title} maxLength={120} onValueChange={(value) => setDraft({ ...draft, title: value })} /></Field>
            <Field label="What it remembers" hint="New words here are yours: its later runs leave this fact as you wrote it. Forget it to let the agent write it again."><Textarea rows={6} value={draft.body} maxLength={2000} onValueChange={(value) => setDraft({ ...draft, body: value })} /></Field>
            <Field label="Stays fresh" hint="Leave as it is, or set again">
              <Select value={draft.freshDays} onValueChange={(value) => setDraft({ ...draft, freshDays: value })}
                options={[{ value: "", label: "As it is" }, { value: "7", label: "A week from now" }, { value: "30", label: "A month from now" }, { value: "365", label: "A year from now" }, { value: "always", label: "Always" }]} />
            </Field>
          </div>
        </Sheet>
      )}
    </div>
  );
}

/** Saves an agent's facts as one Markdown file, from the page: the Documentation Writer's pages are its facts. */
export function downloadNotes(agentName: string, facts: Parameters<typeof notesMarkdown>[1], at: Date) {
  const blob = new Blob([notesMarkdown(agentName, facts, at)], { type: "text/markdown;charset=utf-8" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `${fileStem(agentName)}-${at.toLocaleDateString("en-CA")}.md`;
  link.click();
  // Released a moment later: at once, some browsers cancel the download (the Logs page waits too).
  setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
}
