/**
 * Cards that close themselves (audit 2026-12-27). Of 15 cards in a month a person decided none: ten
 * lapsed a week or more after the problem they were about had gone, and one was named every morning
 * for two weeks. An open plan is closed, with the reason kept on it, when
 *
 * - every alert it is about has been clear for `cardClearMs` (a container that goes unhealthy and
 *   comes back does not close and reopen it); or
 * - one of its steps can no longer be proposed: the app was removed, the owner stopped it, the
 *   operation is gone. The same look titles a card the model titled by what its steps do.
 *
 * A card with a step that waits for approval or was approved is a person's by then, and stays. Part
 * of the agents service (service.mjs), which hands it what it uses.
 */
import { clip } from "./common.mjs";
import { alertProblems, problemsIn, sameProblem } from "./problems.mjs";

/**
 * @param {{
 *   store: any, state: any, now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit,
 *   limits: { cardClearMs: number, cardCheckMs: number },
 *   checkSteps: (proposal: any) => Promise<{ steps: any[], dropped: Array<{ reason: string }>, title: string }>,
 *   stepTaken: (step: any) => boolean,
 * }} deps `checkSteps`: a card's steps held to today's registry and server, as a new plan's are.
 */
export function createCardClosing({ store, state, now, audit, limits, checkSteps, stepTaken }) {
  let lastCheck = 0;
  const ledger = () => state.getSetting?.("healthAlertsState", {}) ?? {};
  const openPlans = () => store.listProposals({ limit: 200 }).filter((proposal) => proposal.kind === "plan" && proposal.source === "agent" && !proposal.steps.some(stepTaken));

  /**
   * The live alerts a plan is about, by key: those whose problem its words name, or, when they name
   * none, the one that started its run.
   * @param {any} run @param {string} words the plan's title and reason @param {string[]} names
   */
  function alertsAbout(run, words, names) {
    const problems = problemsIn(words, { names });
    const alerts = alertProblems(ledger(), { names });
    const named = alerts.filter((alert) => alert.problems.some((held) => problems.some((problem) => sameProblem(held, problem)))).map((alert) => alert.key);
    if (named.length) return named.slice(0, 8);
    const started = run.trigger?.event === "health.alert" ? run.trigger.subject : null;
    return started && !problems.length && alerts.some((alert) => alert.key === started) ? [started] : [];
  }

  function close(proposal, reason) {
    const closed = store.closeProposal(proposal.id, { reason: clip(reason, 300), at: now().toISOString() });
    if (closed) audit("agents.proposal.closed", { actorId: null, subjectId: proposal.id, details: { agentId: proposal.agentId, reason: clip(reason, 200) } });
    return closed;
  }

  /** After each health round: the ledger holds an alert until it has cleared, also while its evidence is missing. */
  function onRound() {
    const live = ledger();
    const at = now();
    for (const proposal of openPlans()) {
      const about = Array.isArray(proposal.flags?.alerts) ? proposal.flags.alerts : [];
      if (!about.length) continue;
      const since = proposal.flags.clearedSince ?? null;
      if (about.some((alert) => Object.hasOwn(live, alert.key))) {
        if (since) store.mergeProposalFlags(proposal.id, { clearedSince: null });
      } else if (!since) store.mergeProposalFlags(proposal.id, { clearedSince: at.toISOString() });
      else if (at.getTime() - Date.parse(since) >= limits.cardClearMs) {
        close(proposal, `The ${about.length === 1 ? "alert" : "alerts"} it was about cleared: ${about.map((alert) => alert.title).join("; ")}.`);
      }
    }
  }

  /** Every `cardCheckMs`, and at the first tick after a start. */
  async function recheck() {
    const at = now().getTime();
    if (at - lastCheck < limits.cardCheckMs) return;
    lastCheck = at;
    for (const proposal of openPlans()) {
      const checked = await checkSteps(proposal);
      // A person may have decided the card, or staged a step, while its steps were looked at.
      const current = store.getProposal(proposal.id);
      if (current?.state !== "open" || current.steps.some(stepTaken)) continue;
      if (checked.dropped.length) close(proposal, `It can no longer be carried out as written: ${checked.dropped[0].reason}.`);
      else if (checked.title !== proposal.title) store.retitleProposal(proposal.id, { title: checked.title, reason: clip(`${proposal.title}: ${proposal.reason}`, 700) });
    }
  }

  /** What a new card keeps of the alerts it is about: their keys, and their titles for when they are gone. */
  function alertFlags(run, words, names) {
    const live = ledger();
    const keys = alertsAbout(run, words, names);
    return keys.length ? { alerts: keys.map((key) => ({ key, title: clip(live[key]?.title ?? key, 120) })), clearedSince: null } : {};
  }

  return { onRound, recheck, alertFlags };
}
