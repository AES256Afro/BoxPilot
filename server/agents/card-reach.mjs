/**
 * Cards that reach someone (M108): a plan an agent proposes again is the card already waiting, kept
 * open longer, not a second card; a run its schedule started is told which of its plans still wait;
 * and cards no person asked for are said once a day in the owner's notifications, and once more the
 * day before they lapse. Part of the agents service (service.mjs), which hands it what it uses.
 */
import { canonicalJson, clip } from "./common.mjs";
import { neutralizeLinks } from "./zulip.mjs";

/** Where the daily notice keeps when it last went out. */
const noticeKey = "agentsCardsNotice";
const dayMs = 86_400_000;
/** Kinds of run nobody waits on: what they propose is found on a page, not in an answer. */
const unattendedKinds = new Set(["schedule", "event", "webhook"]);

/**
 * @param {{
 *   store: any, state: any, now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit,
 *   limits: { proposalTtlMs: number, dismissedQuietMs: number },
 *   healthAlerts?: any,
 *   notifyOn: () => boolean,
 *   agentNameOf: (agentId: string) => string,
 * }} deps
 */
export function createCardReach({ store, state, now, audit, limits, healthAlerts = null, notifyOn, agentNameOf }) {
  const sameSteps = (left, right) => left.length === right.length
    && left.every((step, index) => step.operationId === right[index]?.operationId && canonicalJson(step.parameters ?? {}) === canonicalJson(right[index]?.parameters ?? {}));

  /**
   * The open plan this run's plan repeats: the same agent's, for the same person or role, with the
   * same operations and settings in the same order. Found, it stays open another `proposalTtlMs`
   * and is told of again before it lapses (audit function 5.3: Storage Watch left the same
   * reclaim card every night, up to seven open at once).
   */
  function keepRepeat(run, steps) {
    const held = store.listOpenPlans(run.agentId).find((proposal) => proposal.forRole === run.readRole && (proposal.requestedBy ?? null) === (run.requestedBy ?? null) && sameSteps(proposal.steps, steps));
    if (!held) return null;
    store.extendProposal(held.id, new Date(now().getTime() + limits.proposalTtlMs).toISOString());
    audit("agents.proposal.repeated", { actorId: run.requestedBy, subjectId: held.id, details: { agentId: run.agentId, runId: run.id } });
    return store.getProposal(held.id) ?? held;
  }

  /** The same agent's plans for the same person or role a person dismissed within `dismissedQuietMs`. */
  const dismissedFor = (run) => store.listDismissedPlans(run.agentId, new Date(now().getTime() - limits.dismissedQuietMs).toISOString())
    .filter((proposal) => proposal.forRole === run.readRole && (proposal.requestedBy ?? null) === (run.requestedBy ?? null));

  /**
   * The dismissed plan this run's plan repeats, or null (M68): dismissals were kept and nothing
   * read them, so a scheduled agent proposed the plan a person had just turned down, every night.
   * Said to the model with when it may come back. A person who asks gets their own card: only a
   * card for the same person, or for nobody, is matched.
   */
  function dismissedRepeat(run, steps) {
    const dismissed = dismissedFor(run).find((proposal) => sameSteps(proposal.steps, steps));
    if (!dismissed) return null;
    audit("agents.proposal.withheld", { actorId: run.requestedBy, subjectId: dismissed.id, details: { agentId: run.agentId, runId: run.id } });
    return { ...dismissed, quietUntil: new Date(Date.parse(dismissed.decidedAt) + limits.dismissedQuietMs).toISOString() };
  }

  /**
   * The plans a run nobody waits on left earlier that still wait, for its task: a scheduled agent
   * is never told its card from last night is open, so it proposed it again. Its own words, so
   * they go to the model as data.
   */
  function openCardsFor(run, spec) {
    if (run.requestedBy || !spec?.outputs?.proposals || !unattendedKinds.has(run.kind)) return [];
    return store.listOpenPlans(run.agentId).filter((proposal) => !proposal.requestedBy && proposal.forRole === run.readRole).slice(0, 5)
      .map((proposal) => ({ title: proposal.title, createdAt: proposal.createdAt }));
  }

  /** The plans a person dismissed lately, for the same task (M68): told so the model spends no step proposing them. */
  function dismissedCardsFor(run, spec) {
    if (run.requestedBy || !spec?.outputs?.proposals || !unattendedKinds.has(run.kind)) return [];
    return dismissedFor(run).slice(0, 5).map((proposal) => ({ title: proposal.title, decidedAt: proposal.decidedAt }));
  }

  /**
   * One notice a day at most (audit QoL 5.4): the cards no person asked for, which nobody is shown
   * in an answer. A card is counted once when it is new and once more on its last day: notices are
   * a day apart, so a card is within a day of lapsing at one of them only, and a card a repeat kept
   * open is told of again before its new last day. Owner-bound, as every BoxPilot notice is; the
   * Agents item's count is the operators' and the owner's alike.
   */
  async function tellCardsWaiting() {
    if (!healthAlerts?.tell || !notifyOn()) return null;
    const at = now();
    const last = state.getSetting?.(noticeKey, null);
    if (last?.at && at.getTime() - Date.parse(last.at) < dayMs) return null;
    const open = store.listProposals({ limit: 200 }).filter((proposal) => !proposal.requestedBy);
    const fresh = open.filter((proposal) => !proposal.flags?.told);
    const lapsing = open.filter((proposal) => proposal.flags?.told && Date.parse(proposal.expiresAt) - at.getTime() < dayMs);
    if (!fresh.length && !lapsing.length) return null;
    const names = [...new Set(fresh.map((proposal) => (proposal.agentId ? agentNameOf(proposal.agentId) : "BoxPilot")))];
    const listed = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];
    const title = `${open.length} agent ${open.length === 1 ? "card waits" : "cards wait"} for you`;
    const message = [
      fresh.length ? `${fresh.length} new from ${listed}.` : null,
      lapsing.length ? `${lapsing.length} ${lapsing.length === 1 ? "lapses" : "lapse"} within a day unless someone decides ${lapsing.length === 1 ? "it" : "them"}.` : null,
      "Open Agents in BoxPilot to stage or dismiss them.",
    ].filter(Boolean).join(" ");
    await healthAlerts.tell({ key: "agent.cards", title: neutralizeLinks(clip(title, 80)), message: neutralizeLinks(message), priority: "default" });
    const stamp = at.toISOString();
    for (const proposal of fresh) store.mergeProposalFlags(proposal.id, { told: stamp });
    state.setSetting?.(noticeKey, { at: stamp }, { updatedBy: null });
    return { fresh: fresh.length, lapsing: lapsing.length };
  }

  return { keepRepeat, dismissedRepeat, openCardsFor, dismissedCardsFor, tellCardsWaiting };
}
