import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { PendingOperation } from "./ApproveDialog";
import type { ViewName } from "../data";
import { appFactsFrom } from "../home/facts";
import { readJson } from "../http";
import { Button, Notice, RiskTag, type RiskTier } from "../ui";
import { useDialogFocus } from "../useDialogFocus";
import { AreaIcon, BellIcon, ExternalIcon, PlusIcon, RunIcon, SearchIcon, SparkIcon } from "./areaIcons";
import "./command.css";
import { actionCommands, buildCommands, searchCommands, suggestedCommands, type AppActionFacts, type CatalogEntry, type Command, type CommandGroup } from "./commandIndex";
import { useApprovalsWaiting, useLatestFailure } from "./approvalsWaiting";
import { askAssistantEvent, openActivity, openNotifications, type AskContext } from "../activityEvents";

/*
 * The command bar (M33.2): Ctrl K or Cmd K anywhere, "/" when nothing is being typed into, or the
 * search box in the top bar. Typing
 * finds any page, app or feature. Where the local assistant is set up (M34.2) the last choice asks
 * it the question instead; where it is not, the bar says so and stays a search box. The assistant
 * never runs anything: a step it suggests opens the ordinary approval dialog at its own tier.
 */

interface AssistantStatus { ready: boolean; chatModel?: string | null; problem?: { reason: string; message: string } | null }
interface PlanStep { operationId: string; title: string; risk: RiskTier; readOnly: boolean; parameters: Record<string, unknown>; why?: string }
interface AskResult {
  answer: string;
  sources?: Array<{ id: string; kind: string; title: string; cited?: boolean }>;
  plan?: { steps: PlanStep[]; dropped?: Array<{ reason: string }> } | null;
  model?: string | null;
  degraded?: { reason: string; message: string } | null;
}

type Option = { kind: "command"; command: Command } | { kind: "ask"; question: string };

export interface CommandBarProps {
  csrfToken: string;
  onNavigate: (view: ViewName, options?: { app?: string; tab?: string; sheet?: string }) => void;
  /** Opens the approval dialog for a step the assistant suggested, or an action chosen here (M36). */
  onStart: (operation: PendingOperation) => void;
  /** Who is asking: actions are offered only where this role could start them. None, no actions. */
  role?: string | null;
  /** Signs out, as the bar's own button does. Without it the bar offers no "Sign out". */
  onSignOut?: () => void;
}

/** Where a "/" is something being typed, not the shortcut. */
const typingPlaces = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

interface FirstAsk { question: string; context: AskContext }

export function CommandBar({ csrfToken, onNavigate, onStart, role = null, onSignOut }: CommandBarProps) {
  const [open, setOpen] = useState(false);
  // A question asked from elsewhere (a failed job's "Ask the assistant"), put as the bar opens.
  const [firstAsk, setFirstAsk] = useState<FirstAsk | null>(null);
  useEffect(() => {
    const onAsk = (event: Event) => {
      const detail = (event as CustomEvent<Partial<FirstAsk>>).detail;
      if (typeof detail?.question !== "string" || !detail.question.trim()) return;
      setFirstAsk({ question: detail.question.trim().slice(0, 2_000), context: detail.context ?? {} });
      setOpen(true);
    };
    window.addEventListener(askAssistantEvent, onAsk);
    return () => window.removeEventListener(askAssistantEvent, onAsk);
  }, []);
  // Attached as the bar is drawn, so the shortcut works the moment the bar can be seen.
  useLayoutEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const chord = (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "k";
      // "/" on its own, in every look, unless it is being typed somewhere or a look's own bar took
      // it already (Phosphor's does, and has opened this).
      const slash = event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.repeat && !event.defaultPrevented
        && !(event.target instanceof Element && event.target.closest(typingPlaces));
      if (!chord && !slash) return;
      // Another dialog holds the keyboard; opening this over it would leave two fighting for focus.
      if (document.querySelector('[aria-modal="true"]:not(.command-dialog)')) return;
      // Open already, "/" is a character for its own search box.
      if (slash && document.querySelector(".command-dialog")) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const mac = isMac();
  return (
    <>
      <button type="button" className="command-trigger" aria-haspopup="dialog" aria-keyshortcuts={mac ? "Meta+K /" : "Control+K /"} onClick={() => setOpen(true)}>
        <SearchIcon className="command-trigger__icon" />
        <span className="command-trigger__label">Search pages, apps and settings</span>
        <kbd className="command-trigger__keys" aria-hidden="true">{mac ? "⌘K" : "Ctrl K"}</kbd>
      </button>
      {open && <CommandDialog key={firstAsk ? `ask-${firstAsk.question}` : "search"} csrfToken={csrfToken} role={role} firstAsk={firstAsk} onClose={() => { setOpen(false); setFirstAsk(null); }} onNavigate={onNavigate} onStart={onStart} onSignOut={onSignOut} />}
    </>
  );
}

const groupIcon = (command: Command): ReactNode => {
  if (command.action) return <RunIcon />;
  if (command.href) return <ExternalIcon />;
  if (command.job || command.shell === "activity" || command.shell === "notifications") return <BellIcon />;
  if (command.shell) return <RunIcon />;
  if (command.label.startsWith("Install ")) return <PlusIcon />;
  return command.view ? <AreaIcon view={command.view} /> : null;
};

function CommandDialog({ csrfToken, onClose, onNavigate, onStart, role, onSignOut, firstAsk = null }: CommandBarProps & { onClose: () => void; firstAsk?: FirstAsk | null }) {
  const dialogRef = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();
  const optionId = (index: number) => `${listId}-option-${index}`;
  useDialogFocus(dialogRef);
  useEffect(() => { inputRef.current?.focus(); }, []);

  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [catalog, setCatalog] = useState<CatalogEntry[]>([]);
  const [appActions, setAppActions] = useState<AppActionFacts[]>([]);
  // The apps could not be listed (M50): said in the empty result, where "Nothing matches" made an installed app look absent.
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [assistant, setAssistant] = useState<AssistantStatus | "failed" | null>(null);
  const [asked, setAsked] = useState<{ question: string; result: AskResult | null; error: string | null } | null>(null);
  const asking = useRef<AbortController | null>(null);
  // Sign out asks first, here in the bar: it was the first result for "si" and Enter ended the session.
  const [leaving, setLeaving] = useState(false);
  const leaveRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => { if (leaving) leaveRef.current?.querySelector("button")?.focus(); }, [leaving]);

  useEffect(() => {
    let cancelled = false;
    // Every app in the catalog, installed first; a failure leaves pages and features to search.
    fetch("/api/v1/catalog?view=summary")
      .then((response) => readJson<Parameters<typeof appFactsFrom>[0]>(response))
      .then((body) => {
        const installed = new Map(appFactsFrom(body, []).apps.map((app) => [app.id, app]));
        const entries = (body.applications ?? []).flatMap((entry) => (entry.manifest?.id ? [{
          id: entry.manifest.id, name: entry.manifest.name ?? entry.manifest.id, category: entry.manifest.category ?? "",
          installed: installed.has(entry.manifest.id), url: installed.get(entry.manifest.id)?.url ?? null,
        }] : []));
        // What can be done to each installed app (M36): back it up where it keeps data, restart,
        // stop, start or resume it, update it when one is ready.
        const backedUp = new Set((body.applications ?? []).filter((entry) => (entry.manifest as { keepsBackup?: boolean } | undefined)?.keepsBackup === true).map((entry) => entry.manifest?.id));
        const actions = [...installed.values()].map((app) => ({ id: app.id, name: app.name, running: app.running, paused: app.paused, updateAvailable: app.updateAvailable, backup: backedUp.has(app.id) }));
        if (!cancelled) { setCatalog(entries); setAppActions(actions); setCatalogFailed(false); }
      })
      .catch(() => { if (!cancelled) setCatalogFailed(true); });
    fetch("/api/v1/assistant/status")
      .then((response) => readJson<AssistantStatus>(response))
      .then((status) => { if (!cancelled) setAssistant(typeof status?.ready === "boolean" ? status : "failed"); })
      .catch(() => { if (!cancelled) setAssistant("failed"); });
    return () => { cancelled = true; asking.current?.abort(); };
  }, []);

  // An answer can take a minute to come, so one Escape does not throw it away: with a question
  // asked (answered or still being answered) Escape goes back to the list, and the next one closes.
  const answering = useRef(false);
  answering.current = asked !== null;
  const leavingNow = useRef(false);
  leavingNow.current = leaving;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (leavingNow.current) { setLeaving(false); inputRef.current?.focus(); }
      else if (answering.current) { asking.current?.abort(); setAsked(null); inputRef.current?.focus(); }
      else onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const ready = assistant !== null && assistant !== "failed" && assistant.ready;
  const actions = useMemo(() => actionCommands(appActions, role), [appActions, role]);
  const canSignOut = Boolean(onSignOut);
  const commands = useMemo(() => buildCommands(catalog, actions).filter((command) => command.shell !== "sign-out" || canSignOut), [catalog, actions, canSignOut]);
  const waiting = useApprovalsWaiting();
  const failure = useLatestFailure();
  const typed = query.trim();
  const options: Option[] = useMemo(() => [
    ...(typed ? [] : suggestedCommands({ waiting, failure, actions })).map((command) => ({ kind: "command" as const, command })),
    ...searchCommands(commands, query).map((command) => ({ kind: "command" as const, command })),
    ...(ready && typed ? [{ kind: "ask" as const, question: typed }] : []),
  ], [commands, query, ready, typed, waiting, failure, actions]);
  // Back to the top when the list underneath changes too: an approval staged or a failure landing
  // while the empty bar is open shifts the Suggested rows, and Enter would choose whatever slid in.
  const firstOption = options[0]?.kind === "command" ? options[0].command.id : options[0]?.kind ?? null;
  useEffect(() => setActive(0), [query, options.length, firstOption]);

  const ask = useCallback(async (question: string, context?: AskContext) => {
    asking.current?.abort();
    const controller = new AbortController();
    asking.current = controller;
    setAsked({ question, result: null, error: null });
    try {
      const response = await fetch("/api/v1/assistant/ask", {
        method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json", Accept: "application/json", "X-BoxPilot-CSRF": csrfToken },
        body: JSON.stringify(context && Object.keys(context).length ? { question, context } : { question }),
      });
      const result = await readJson<AskResult>(response);
      if (!controller.signal.aborted) setAsked({ question, result, error: null });
    } catch (error) {
      if (!controller.signal.aborted) setAsked({ question, result: null, error: error instanceof Error ? error.message : "The assistant could not answer" });
    }
  }, [csrfToken]);

  // Asked from elsewhere: put once the assistant says it is set up; otherwise the question waits in
  // the box and the foot of the bar says why it was not asked.
  const askedFirst = useRef(false);
  useEffect(() => {
    if (!firstAsk || askedFirst.current || assistant === null) return;
    askedFirst.current = true;
    setQuery(firstAsk.question);
    if (ready) void ask(firstAsk.question, firstAsk.context);
  }, [firstAsk, assistant, ready, ask]);

  const choose = (option: Option | undefined) => {
    if (!option) return;
    if (option.kind === "ask") { void ask(option.question); return; }
    const { command } = option;
    // Sign out is asked about first, with the bar still open; nothing else here ends anything.
    if (command.shell === "sign-out") { setLeaving(true); return; }
    onClose();
    // An action goes through the ordinary approval dialog, at its own tier; nothing runs from here.
    if (command.action) { onStart({ operationId: command.action.operationId, title: command.action.title, parameters: command.action.parameters, preview: <span>{command.action.preview}</span> }); return; }
    if (command.job) { openActivity(command.job); return; }
    if (command.shell === "activity") { openActivity(); return; }
    if (command.shell === "notifications") { openNotifications(); return; }
    if (command.href) window.open(command.href, "_blank", "noopener,noreferrer");
    else if (command.view) onNavigate(command.view, command.app || command.tab ? { app: command.app, tab: command.tab, ...(command.sheet ? { sheet: command.sheet } : {}) } : undefined);
  };

  const stay = () => { setLeaving(false); inputRef.current?.focus(); };
  const leave = () => { onClose(); onSignOut?.(); };

  const onInputKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (asked || leaving) return;
    if (event.key === "ArrowDown") { event.preventDefault(); setActive((index) => Math.min(index + 1, options.length - 1)); }
    else if (event.key === "ArrowUp") { event.preventDefault(); setActive((index) => Math.max(index - 1, 0)); }
    else if (event.key === "Enter") { event.preventDefault(); choose(options[active]); }
  };

  useEffect(() => { document.getElementById(optionId(active))?.scrollIntoView?.({ block: "nearest" }); });

  const backToSearch = () => { asking.current?.abort(); setAsked(null); inputRef.current?.focus(); };
  const runStep = (step: PlanStep) => {
    onClose();
    onStart({ operationId: step.operationId, title: step.title, parameters: step.parameters ?? {}, preview: step.why ? <span>{step.why}</span> : undefined, proposedBy: "The assistant" });
  };

  // Options grouped under their headings; the index runs on across groups for the active option.
  const groups: Array<{ name: CommandGroup | "Assistant"; items: Array<{ option: Option; index: number }> }> = [];
  options.forEach((option, index) => {
    const name = option.kind === "ask" ? "Assistant" : option.command.group;
    const group = groups.at(-1)?.name === name ? groups.at(-1)! : (groups.push({ name, items: [] }), groups.at(-1)!);
    group.items.push({ option, index });
  });

  const model = assistant && assistant !== "failed" ? assistant.chatModel ?? "the local model" : "the local model";
  const assistantLine = assistant === null ? "Checking whether the local assistant is set up…"
    : assistant === "failed" ? "The local assistant did not answer, so this only searches."
      : assistant.ready ? `Type a question and choose Ask to put it to ${model}, which runs on this server.`
        : `The local assistant is not set up, so this only searches.${assistant.problem?.message ? ` ${assistant.problem.message}` : ""}`;

  return createPortal(
    <div className="command-overlay" role="presentation" onMouseDown={() => { if (!asked && !leaving) onClose(); }}>
      <section ref={dialogRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Search BoxPilot" className="command-dialog" onMouseDown={(event) => event.stopPropagation()}>
        <div className="command-input">
          <SearchIcon className="command-input__icon" />
          <input
            ref={inputRef}
            role="combobox"
            aria-label="Search pages, apps and settings"
            aria-expanded={!asked && !leaving && options.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={!asked && !leaving && options.length > 0 ? optionId(active) : undefined}
            placeholder={ready ? "Search, or ask the assistant" : "Search pages, apps and settings"}
            autoComplete="off"
            spellCheck={false}
            value={query}
            readOnly={Boolean(asked) || leaving}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onInputKey}
          />
          <button className="command-close" type="button" aria-label="Close dialog" onClick={onClose}>Esc</button>
        </div>

        {leaving ? (
          <div className="command-answer" role="group" aria-labelledby={`${listId}-leave`}>
            <p id={`${listId}-leave`} className="command-answer__question">Sign out of BoxPilot on this device?</p>
            <div className="command-answer__actions" ref={leaveRef}>
              {/* Enter confirms only once the question is showing: the press that chose "Sign out", held, does nothing here. */}
              <Button variant="primary" onClick={leave} onKeyDown={(event) => { if (event.key !== "Enter") return; event.preventDefault(); if (!event.repeat) leave(); }}>Sign out</Button>
              <Button variant="ghost" onClick={stay}>Stay signed in</Button>
            </div>
          </div>
        ) : asked ? (
          <div className="command-answer" aria-live="polite" aria-busy={!asked.result && !asked.error}>
            <p className="command-answer__question">{asked.question}</p>
            {!asked.result && !asked.error && <p className="command-answer__wait">Asking {model}. On a processor without a GPU an answer can take a minute.</p>}
            {asked.error && <Notice tone="danger" live title="The assistant did not answer">{asked.error}</Notice>}
            {asked.result && (
              <>
                {asked.result.degraded && <Notice tone="warning">{asked.result.degraded.message}</Notice>}
                <div className="command-answer__text">{asked.result.answer}</div>
                {(asked.result.sources ?? []).length > 0 && (
                  <details className="command-answer__sources">
                    <summary>Drawn from {asked.result.sources!.length === 1 ? "one source" : `${asked.result.sources!.length} sources`}</summary>
                    <ul>{asked.result.sources!.map((source) => <li key={source.id}><span>{source.title}</span><small>{source.kind}{source.cited ? " · cited" : ""}</small></li>)}</ul>
                  </details>
                )}
                {(asked.result.plan?.steps ?? []).length > 0 && (
                  <section className="command-plan" aria-label="Suggested steps">
                    <h3>Suggested steps</h3>
                    <ol>
                      {asked.result.plan!.steps.map((step, index) => (
                        <li key={`${step.operationId}-${index}`}>
                          <div><strong>{step.title}</strong>{step.why && <span>{step.why}</span>}</div>
                          {step.readOnly
                            ? <span className="command-plan__read">Only reads</span>
                            : <><RiskTag risk={step.risk} /><Button risk={step.risk} onClick={() => runStep(step)}>Review</Button></>}
                        </li>
                      ))}
                    </ol>
                    <p className="command-answer__note">Nothing runs until you approve it, at its own tier.</p>
                  </section>
                )}
                <p className="command-answer__note">Written by {asked.result.model ?? model} on this server from the sources above. Check it against them before acting on it.</p>
              </>
            )}
            <div className="command-answer__actions">
              {!asked.result && !asked.error && <Button variant="ghost" onClick={backToSearch}>Stop</Button>}
              <Button variant="ghost" onClick={backToSearch}>Back to search</Button>
            </div>
          </div>
        ) : (
          <div id={listId} role="listbox" aria-label="Results" className="command-results">
            {groups.map((group) => (
              <div key={group.name} role="group" aria-label={group.name}>
                <div className="command-group" aria-hidden="true">{group.name}</div>
                {group.items.map(({ option, index }) => (
                  <div
                    key={option.kind === "ask" ? "ask" : option.command.id}
                    id={optionId(index)}
                    role="option"
                    aria-selected={index === active}
                    className="command-option"
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseMove={() => { if (index !== active) setActive(index); }}
                    onClick={() => choose(option)}
                  >
                    <span className="command-option__icon" aria-hidden="true">{option.kind === "ask" ? <SparkIcon /> : groupIcon(option.command)}</span>
                    <span className="command-option__label">{option.kind === "ask" ? <>Ask: <q>{option.question}</q></> : option.command.label}</span>
                    <span className="command-option__hint">{option.kind === "ask" ? model : option.command.action ? <><RiskTag risk={option.command.action.risk} short /> {option.command.hint}</> : option.command.hint}</span>
                  </div>
                ))}
              </div>
            ))}
            {options.length === 0 && <p className="command-empty">Nothing matches <q>{typed}</q>.{catalogFailed ? " The apps could not be listed, so none of them is found here; pages and settings still are." : ""}</p>}
          </div>
        )}
        <footer className="command-foot" role="status">{assistantLine}</footer>
      </section>
    </div>,
    document.body,
  );
}
