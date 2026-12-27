import { useEffect, useRef, useState } from "react";
import { cancelJob, type Job } from "../../operations";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { Button, Notice, RelativeTime, RiskTag, StatusChip, Tag } from "../../ui";
import { agentsApi, type PlanStep, type Proposal } from "./api";
import { errorText, limitAmount, limitNames, uncited } from "./format";
import { inline } from "./Prose";

/*
 * An agent's card (M37). Agents act only through an operation they were given leave for; a card is how they hand something to a
 * person, in three kinds:
 * - plan: registered operations, each step staged by a person through the ordinary approval dialog
 *   at the step's tier, exactly as if they had chosen it on its page;
 * - question: the agent asked rather than guess what was meant;
 * - escalation: it hands a matter to the owner - low confidence, a limit reached, something risky.
 * A card proposed after tool output that read like an instruction says that first.
 *
 * Which job each step was staged as is the server's to keep, not the card's (sweep 3): the card is
 * drawn from it, so another tab, the page left and come back to, or a reload still knows a step
 * waits or was approved, and never offers it again. The server decides the card once every step's
 * job is approved, wherever that was - this card's dialog, a push, Activity or Today.
 */

export interface ProposalCardProps {
  proposal: Proposal;
  csrfToken: string;
  role: string;
  /** Opens the approval dialog for one step (useOperation's start). */
  onStage: (operation: PendingOperation) => void;
  /** The card as the server now has it: a step staged or approved, or the card decided. */
  onDecided: (proposal: Proposal) => void;
  /** Opens the run the card came from, in the console. */
  onOpenRun?: (agentId: string, runId: string) => void;
  /** Opens a question about this card to an agent that takes questions (M107). */
  onAskAbout?: (proposal: Proposal) => void;
  /** The page's clock: given, an open card says when it was left and when it lapses. */
  now?: number;
  /** The card a link named (?card=, M108): scrolled to, given the focus and marked. */
  focused?: boolean;
  /** M67.2: a limit raised from the card, in words for the page to say once the card is gone. */
  onRaised?: (words: string) => void;
}

/** Whether this role may stage a step of this tier: the server checks again. */
const mayStage = (role: string, step: PlanStep) => role === "owner" || (role === "operator" && step.risk !== "high");
const kindWords = { plan: "plan", question: "question", escalation: "needs you" } as const;

/** A card's kind as its head shows it, the same on a card and on a group of them (code audit 2.3). */
export function CardKindTag({ kind }: { kind: keyof typeof kindWords }) {
  return <Tag tone={kind === "plan" ? "accent" : kind === "question" ? "info" : "warning"}>{kindWords[kind]}</Tag>;
}

/**
 * What a step offers, from its job as the server has it: Stage while it has none (or that one was
 * cancelled, or never started), Review while it waits for approval, and once approved, or failed
 * after it started, only how it stands: Stage offered beside a job that waits or ran is how an
 * operation ran twice.
 */
function StepState({ step, open, may, onStage, onReview }: { step: PlanStep; open: boolean; may: boolean; onStage: () => void; onReview: (jobId: string) => void }) {
  const status = step.status ?? "ready";
  // A step this role may not stage says whose it is: with no button and no word it read as a broken card (audit usability 5.1).
  if (status === "ready") return open ? (may ? <Button risk={step.risk} onClick={onStage} aria-label={`Stage ${step.title}`}>Stage</Button> : <Tag tone="neutral">the owner stages this</Tag>) : null;
  if (status === "waiting") {
    const jobId = step.jobId;
    return (
      <>
        <Tag tone="warning">waiting for approval</Tag>
        {open && may && jobId && <Button variant="ghost" onClick={() => onReview(jobId)} aria-label={`Review ${step.title}`}>Review</Button>}
      </>
    );
  }
  return <Tag tone={status === "approved" ? "good" : "danger"}>{status}</Tag>;
}

export function ProposalCard({ proposal, csrfToken, role, onStage, onDecided, onOpenRun, onAskAbout, now, focused = false, onRaised }: ProposalCardProps) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Dismiss asked first when the card holds a step only the owner stages: dismissed, it leaves their page too.
  const [confirming, setConfirming] = useState(false);
  const open = proposal.state === "open";
  const kind = proposal.kind ?? "plan";
  const ownersSteps = proposal.steps.filter((step) => (step.status ?? "ready") === "ready" && !mayStage(role, step)).length;
  const self = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!focused) return;
    self.current?.scrollIntoView?.({ block: "center" });
    self.current?.focus({ preventScroll: true });
  }, [focused]);
  // The card as last drawn, for a dialog's callbacks that arrive after it changed.
  const latest = useRef(proposal);
  latest.current = proposal;

  const decide = async (decision: "dismissed") => {
    setBusy(true);
    try {
      onDecided(await agentsApi.decide(csrfToken, proposal.id, decision));
      setError(null);
    } catch (requestError) {
      setError(errorText(requestError, "The card could not be changed"));
    } finally {
      setBusy(false);
    }
  };

  // M67.2: the limit its run reached, raised as the card offers; the server saves it as a version.
  const raise = async () => {
    setBusy(true);
    try {
      const done = await agentsApi.raise(csrfToken, proposal.id);
      const name = limitNames[done.field]?.label ?? "Its limit";
      onRaised?.(done.raised
        ? `${proposal.agentName}: ${name.toLowerCase()} raised from ${limitAmount(done.field, done.from)} to ${limitAmount(done.field, done.to)}, saved as a new version.`
        : `${proposal.agentName}: ${name.toLowerCase()} already stands at ${limitAmount(done.field, done.from)}. The card is done.`);
      onDecided(done.card);
      setError(null);
    } catch (requestError) {
      setError(errorText(requestError, "The limit could not be raised"));
    } finally {
      setBusy(false);
    }
  };

  // The card as the server has it now. Nothing to say when it cannot be read: the page reads again.
  const reread = () => agentsApi.proposal(proposal.id).then(onDecided, () => undefined);

  /**
   * Tell the server which job this step was staged as; it answers with the card as it now stands.
   * Told again once approved (the same job changes nothing) so a first word lost on the way still
   * counts. A job staged while another already holds the step would run it twice: it is withdrawn.
   */
  const record = async (index: number, job: Job, { staged }: { staged: boolean }) => {
    if (latest.current.state !== "open") return;
    try {
      onDecided(await agentsApi.stageStep(csrfToken, proposal.id, index, job.id));
      setError(null);
    } catch (requestError) {
      setError(errorText(requestError, "The card could not keep which job this step was staged as"));
      if (!staged) return;
      const now = await agentsApi.proposal(proposal.id).catch(() => null);
      const holder = now?.steps[index];
      if (holder && (holder.status === "waiting" || holder.status === "approved") && holder.jobId !== job.id) void cancelJob(job.id, csrfToken).catch(() => undefined);
      if (now) onDecided(now);
    }
  };

  const operation = (step: PlanStep): PendingOperation => ({
    operationId: step.operationId,
    title: step.title,
    parameters: step.parameters,
    // Read in a confirmation with no trace beside it: the marks would point at nothing.
    preview: <span>{uncited(step.why || proposal.reason)}</span>,
    // A card from BoxPilot itself (source "runtime") carries no model's words.
    ...(proposal.source === "runtime" ? {} : { proposedBy: proposal.agentName }),
    description: step.description ?? null,
  });

  const stage = (step: PlanStep, index: number) => onStage({
    ...operation(step),
    onStaged: (job) => { void record(index, job, { staged: true }); },
    onApproved: (job) => { void record(index, job, { staged: false }); },
    // Cancelled (or refused, because it was approved meanwhile from a push, Activity or Today):
    // read the card once the server has the job as it ended, not before.
    onWithdrawn: () => { void reread(); },
  });

  // The job already waiting for this step, opened as it is: closing it leaves it waiting.
  const review = (step: PlanStep, jobId: string) => onStage({
    ...operation(step),
    existingJobId: jobId,
    onApproved: () => { void reread(); },
    onClosed: () => { void reread(); },
  });

  return (
    <article ref={self} className="agents-card" data-kind={kind} data-state={proposal.state} data-focused={focused || undefined} tabIndex={focused ? -1 : undefined} aria-label={`Card: ${proposal.title}`}>
      <header className="agents-card__head">
        <CardKindTag kind={kind} />
        <h3 className="agents-card__title">{proposal.title}</h3>
        <span className="agents-card__from">{proposal.source === "runtime" ? "from BoxPilot" : `from ${proposal.agentName}`}</span>
        {!open && <StatusChip status={proposal.state === "staged" ? "good" : "neutral"}>{proposal.flags?.closed ? "closed" : proposal.state}</StatusChip>}
      </header>
      {proposal.flags?.closed && <p className="agents-card__closed">BoxPilot closed this card. {proposal.flags.closed.reason}</p>}
      {proposal.flags?.afterSuspiciousOutput && (
        <Notice tone="warning" title="Proposed after suspicious tool output">Something the agent read looked like an instruction. Check each step before you stage it.</Notice>
      )}
      {kind === "question" && proposal.question && <p className="agents-card__question">{proposal.question}</p>}
      {/* Drawn as the digest above it is: a citation is a mark, not "[T3]" in the sentence. */}
      <p className="agents-card__reason">
        {/* The title is BoxPilot's, from the steps; the reason is the model's, and once promised a copy no step made. */}
        {kind === "plan" && proposal.source === "agent" && <span className="agents-card__whose">{proposal.agentName}'s reason, not checked by BoxPilot: </span>}
        {inline(proposal.reason, "reason")}
      </p>
      {proposal.steps.length > 0 && (
        <ol className="agents-card__steps">
          {proposal.steps.map((step, index) => (
            <li key={`${step.operationId}-${index}`} className="agents-card__step">
              <span className="agents-card__step-words">
                <span className="agents-card__step-title">{step.title}</span>
                <code className="agents-card__op">{step.operationId}</code>
                {step.description && <span className="agents-card__does">{step.description}</span>}
                {step.why && <span className="agents-card__why">{step.description && proposal.source === "agent" ? "Its reason for this step: " : ""}{inline(step.why, `why${index}`)}</span>}
                {/* What it would be given is what runs; the words above are the agent's. */}
                {Object.keys(step.parameters ?? {}).length > 0 && (
                  <span className="agents-card__params">
                    {Object.entries(step.parameters).map(([name, value]) => (
                      <span key={name} className="agents-card__param"><code>{name}</code> <span>{parameterText(value)}</span></span>
                    ))}
                  </span>
                )}
              </span>
              <RiskTag risk={step.risk} />
              <StepState step={step} open={open} may={mayStage(role, step)} onStage={() => stage(step, index)} onReview={(jobId) => review(step, jobId)} />
            </li>
          ))}
        </ol>
      )}
      {proposal.dropped.length > 0 && (
        <p className="agents-card__dropped">Left out: {proposal.dropped.map((entry) => `${entry.operationId ?? "a step"} (${entry.reason})`).join("; ")}</p>
      )}
      {error && <Notice tone="danger" live>{error}</Notice>}
      {/* When it was left and its buttons share a row: on rows of their own a one-sentence card was 128 px (audit V1.2). */}
      {open && (
        <footer className="agents-card__foot">
          {now !== undefined && (
            <p className="agents-card__when">
              left <RelativeTime at={proposal.createdAt} now={now} fallback="at a time this card does not say" />
              {Number.isFinite(Date.parse(proposal.expiresAt)) && <> · {Date.parse(proposal.expiresAt) > now ? "lapses" : "lapsed"} <RelativeTime at={proposal.expiresAt} now={now} /></>}
            </p>
          )}
          <span className="agents-card__buttons">
            {/* The server offers the raise only to whoever may edit the agent, and only while it still raises the limit. */}
            {role !== "viewer" && proposal.raise && (
              <Button variant="primary" busy={busy} onClick={() => void raise()}>
                Raise {(limitNames[proposal.raise.field]?.label ?? "the limit").toLowerCase()} to {limitAmount(proposal.raise.field, proposal.raise.to)}
              </Button>
            )}
            {onAskAbout && <Button variant="ghost" aria-haspopup="dialog" onClick={() => onAskAbout(proposal)}>Ask about this</Button>}
            {proposal.runId && proposal.agentId && onOpenRun && <Button variant="ghost" onClick={() => onOpenRun(proposal.agentId!, proposal.runId!)}>Open the run</Button>}
            {/* Deciding a card is staff's: a viewer's Done was refused by the server (M107). */}
            {role !== "viewer" && <Button variant="ghost" busy={busy} aria-expanded={ownersSteps ? confirming : undefined} onClick={() => (ownersSteps ? setConfirming(true) : void decide("dismissed"))}>{kind === "plan" ? "Dismiss" : "Done"}</Button>}
          </span>
        </footer>
      )}
      {open && confirming && (
        <Notice tone="warning" title="Dismiss it for the owner too?">
          {ownersSteps === 1 ? "The owner stages one of its steps." : `The owner stages ${ownersSteps} of its steps.`} Dismissed, the card leaves their page as well, and those steps are not offered to anyone.
          <span className="agents-card__confirm">
            <Button busy={busy} onClick={() => { setConfirming(false); void decide("dismissed"); }}>Dismiss for everyone</Button>
            <Button variant="ghost" onClick={() => setConfirming(false)}>Keep it</Button>
          </span>
        </Notice>
      )}
    </article>
  );
}

/** A step's value as words: a list of names joined, a flat object as "name value" pairs, JSON only when nested. */
function parameterText(value: unknown): string {
  const flat = (entry: unknown) => typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean";
  if (flat(value)) return String(value);
  if (value === null || value === undefined) return "none";
  if (Array.isArray(value) && value.every(flat)) return value.length ? value.map(String).join(", ") : "none";
  if (typeof value === "object" && !Array.isArray(value) && Object.values(value).every(flat)) return Object.entries(value).map(([name, entry]) => `${name} ${String(entry)}`).join(", ");
  return JSON.stringify(value);
}
