/**
 * Answers a person can take further (M107): a question asked about a run, a card or a job they may
 * see, and a finished answer sent to the owner. Part of the agents service (service.mjs), which hands
 * it what it uses.
 *
 * Both are built from BoxPilot's own record of the thing, never from the caller's words for it or the
 * model's: a card's title and reason are written here, and what a question is about reaches the model
 * as data, boxed, with the flag of the run it came from.
 */
import { detectInjection, sanitizeUntrusted } from "../../packages/harness/src/index.mjs";
import { clip, refuse } from "./common.mjs";
import { withoutToolCitations } from "./findings.mjs";
import { finishedStates } from "./store.mjs";

/** How much of what a question is about the model is shown. */
const aboutChars = 1_500;

/**
 * @param {{
 *   store: any, state: any, now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit, redact: BoxPilot.Agents.Redact,
 *   limits: { proposalTtlMs: number },
 *   personOf: BoxPilot.Agents.PersonOf,
 *   canSeeRun: (caller: any, run: any) => boolean,
 *   canSeeProposal: (caller: any, proposal: any) => boolean,
 *   agentNameOf: (agentId: string) => string,
 *   runHop: (run: any) => number | null,
 *   flaggedBy: (run: any) => any[] | null,
 *   presentProposal: (caller: any, proposal: any) => any,
 * }} deps
 */
export function createAgentAnswers({ store, state, now, audit, redact, limits, personOf, canSeeRun, canSeeProposal, agentNameOf, runHop, flaggedBy, presentProposal }) {
  const quoted = (text, length) => `“${clip(String(text ?? "").replace(/\s+/g, " ").trim(), length)}”`;
  const flaggedRun = (run, what) => (run?.flags?.injection
    ? { hop: runHop(run), from: flaggedBy(run), detail: `The ${what} it was asked about came from a run that had read something that looked like an instruction, so this run is treated as if it had read it too.` }
    : null);

  /**
   * What a person's question is about, as `trigger.about`, and the flag it brings, if any. `about`
   * names one of `runId`, `proposalId` or `jobId`; anything the caller may not see is not found.
   * Only a finished run, since a running one has no answer yet.
   */
  function aboutOf(person, about) {
    const named = ["runId", "proposalId", "jobId"].filter((key) => typeof about?.[key] === "string" && about[key]);
    if (named.length !== 1) refuse(400, "Say which run, card or job the question is about", "invalid_about");
    const [key] = named;
    const id = String(about[key]);
    // The title holds words of its own: another person's question, a card's title. The person's own question is theirs.
    const made = (kind, title, text, sourceFlag, { own = false } = {}) => {
      const clean = sanitizeUntrusted(String(text ?? ""), { maxChars: aboutChars, redact });
      const taint = sourceFlag ?? (clean.flags.injection || (!own && detectInjection(title).suspected) ? { hop: 0, from: null, detail: "What it was asked about reads like an instruction." } : null);
      return { about: { kind, id, title: clip(redact(title), 200), text: clean.text }, taint };
    };
    if (key === "runId") {
      const run = store.getRun(id);
      if (!run || !canSeeRun(person, run)) refuse(404, "There is no run with that id", "run_not_found");
      if (!finishedStates.has(run.state)) refuse(409, "Ask about a run once it has finished", "run_not_finished");
      const name = agentNameOf(run.agentId);
      const own = run.requestedBy === person.id;
      // A run that asked back (M108): the question is the reply's subject, and the original request its context.
      if (run.outputKind === "question") return made("question", `${name}'s question back, when asked ${quoted(run.question ?? "", 120)}`, run.answer || "", flaggedRun(run, "question"), { own });
      const title = run.question ? `${name}'s answer to ${quoted(run.question, 120)}` : run.outputKind === "digest" ? `${name}'s digest` : `${name}'s ${run.kind} run`;
      return made("run", title, withoutToolCitations(run.answer || run.reason || "It gave no answer."), flaggedRun(run, "answer"), { own });
    }
    if (key === "proposalId") {
      const proposal = store.getProposal(id);
      if (!proposal || !canSeeProposal(person, proposal)) refuse(404, "There is no card with that id", "proposal_not_found");
      const steps = (proposal.steps ?? []).map((step, index) => `${index + 1}. ${step.title ?? step.operationId ?? "A step"}`);
      const text = [proposal.reason, proposal.question, ...steps].filter(Boolean).join("\n");
      const source = proposal.runId ? store.getRun(proposal.runId) : null;
      return made("card", `${proposal.agentId ? `${agentNameOf(proposal.agentId)}'s card` : "A card"}: ${proposal.title}`, text, flaggedRun(source, "card"));
    }
    const job = typeof state.getJob === "function" ? state.getJob(id) : null;
    // The jobs page's rule: the owner reads every job, anyone else their own.
    if (!job || (person.role !== "owner" && job.createdBy !== person.id)) refuse(404, "There is no job with that id", "job_not_found");
    const text = [`State: ${job.state}.`, job.error ? `Error: ${job.error}` : null, job.finishedAt ? `Finished: ${job.finishedAt}` : null].filter(Boolean).join("\n");
    return made("job", `BoxPilot job ${quoted(job.title ?? job.type, 120)}`, text, null);
  }

  /**
   * "Send to the owner" (M107, QoL Q2.1, features A2.2): a person's own finished answer becomes one
   * card on the owner's page, at most one a run, so the cards a person can send are bounded by the
   * runs M113's share lets them make. The card says who sent which agent's answer to which question,
   * in BoxPilot's words; the answer itself is the run's, opened from the card.
   */
  function sendToOwner(caller, runId) {
    const person = personOf(caller);
    const run = store.getRun(String(runId ?? ""));
    if (!run || run.requestedBy !== person.id || !canSeeRun(person, run)) refuse(404, "There is no run with that id", "run_not_found");
    if (person.role === "owner") refuse(409, "This is already yours: it is on your page", "already_owner");
    if (!["ask", "manual"].includes(run.kind)) refuse(409, "Only a question you asked can be sent", "not_a_question");
    if (!["completed", "degraded"].includes(run.state) || !run.answer) refuse(409, "Send an answer once it has finished", "run_not_finished");
    if (store.listProposalsForRun(run.id).some((proposal) => proposal.flags?.sentBy)) refuse(409, "You already sent this answer to the owner", "already_sent");
    const name = state.findOwnerById?.(person.id)?.username ?? "Someone";
    const agentName = agentNameOf(run.agentId);
    const card = store.createProposal({
      agentId: run.agentId, runId: run.id, source: "person", kind: "escalation",
      title: `${name} sent you ${agentName}'s answer`,
      reason: `They asked: ${quoted(redact(run.question ?? ""), 200)}. Open the run for the answer and how it found it.`,
      flags: { sentBy: person.id, sentByName: name }, forRole: "owner", requestedBy: null,
      expiresAt: new Date(now().getTime() + limits.proposalTtlMs).toISOString(),
    });
    audit("agents.run.sent", { actorId: person.id, subjectId: run.id, details: { agentId: run.agentId, proposalId: card.id } });
    return presentProposal(person, card);
  }

  return { aboutOf, sendToOwner };
}
