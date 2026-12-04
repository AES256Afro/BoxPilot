/**
 * M67.2: a limit card with the raise on it, each limit drawn against what the last runs used, how
 * full the context was on each run, the last fourteen runs on an agent's row, and Delete on the
 * row of an agent never set up.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { agentsSettingKey } from "./common.mjs";

let h;
beforeEach(async () => { h = await createAgentsHarness(); h.enable(); });
afterEach(async () => { await h.close(); });

const owner = () => h.caller("owner");
const make = (template, budget = {}) => {
  const agent = h.service.createAgent(owner(), { template });
  if (!Object.keys(budget).length) return agent;
  const spec = h.service.getAgent(owner(), agent.id).spec;
  return h.service.updateAgent(owner(), agent.id, { spec: { ...spec, budget: { ...spec.budget, ...budget } } });
};
const budgetOf = (agent) => h.store.getAgent(agent.id).spec.budget;

/** A run of the agent finished as the runner finishes one that reached a limit. */
async function finishHitting(agent, { role = "owner", kind = "manual", limit = null, degraded = null, usage = {} } = {}) {
  const run = kind === "eval"
    ? h.store.enqueueRun({ agentId: agent.id, version: h.store.getAgent(agent.id).version, kind, question: "Anything wrong?", readRole: "owner" })
    : h.service.startRun(h.caller(role), agent.id, { kind, ...(kind === "ask" ? { question: "Anything wrong?" } : {}) });
  const claim = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
  expect(claim.run.id).toBe(run.id);
  await h.service.runnerFinish(run.id, claim.lease, {
    outcome: degraded ? "degraded" : "completed", answer: "Nothing is wrong [T1].", usage: { modelMs: 10_000, ...usage },
    ...(limit || degraded ? { limitReached: true } : {}), ...(limit ? { limit } : {}), ...(degraded ? { degradedReason: degraded } : {}),
  });
  return h.store.getRun(run.id);
}
const openCards = (agent) => h.store.listProposals({ states: ["open"], limit: 50 }).filter((card) => card.kind === "escalation" && card.agentId === agent.id);
const shown = (caller, card) => h.service.listProposals(caller).find((entry) => entry.id === card.id);
const refusal = (call) => { try { call(); } catch (error) { return { status: error.status, code: error.code, message: error.message }; } return null; };

describe("a limit card with the raise on it", () => {
  it("offers the limit the run reached, half as much again, and the raise saves a version and closes the card", async () => {
    const scout = make("environment-scout", { stepsPerRun: 8 });
    const before = h.store.getAgent(scout.id).version;
    await finishHitting(scout, { limit: "steps" });
    const [card] = openCards(scout);
    expect(card.reason).toMatch(/reached its limit of 8 tool rounds a run/);
    expect(card.flags.raise).toEqual({ field: "stepsPerRun", from: 8, to: 12 });
    expect(shown(owner(), card).raise).toEqual({ field: "stepsPerRun", from: 8, to: 12 });

    const raised = h.service.raiseLimit(owner(), card.id);
    expect(raised).toMatchObject({ raised: true, field: "stepsPerRun", from: 8, to: 12 });
    expect(raised.card.state).toBe("dismissed");
    expect(raised.card.raise).toBeNull();
    expect(budgetOf(scout).stepsPerRun).toBe(12);
    const agent = h.service.getAgent(owner(), scout.id);
    expect(agent.version).toBe(before + 1);
    expect(agent.versions[0]).toMatchObject({ note: "Raised from a card: its last run reached the limit", createdBy: h.accounts.owner.id });
    expect(h.state.listAudit(20).find((event) => event.type === "agents.proposal.decided")?.details).toEqual({ decision: "raised", field: "stepsPerRun", to: 12 });
    expect(h.state.listAudit(20).find((event) => event.type === "agents.updated")?.details.fields).toEqual(["budget.stepsPerRun"]);
    // Once is all a card raises, and a card marked done raises nothing.
    expect(refusal(() => h.service.raiseLimit(owner(), card.id))).toMatchObject({ status: 409, code: "proposal_decided" });
    expect(budgetOf(scout).stepsPerRun).toBe(12);
    await finishHitting(scout, { limit: "steps" });
    const [next] = openCards(scout);
    expect(next.flags.raise).toEqual({ field: "stepsPerRun", from: 12, to: 18 });
    h.service.decideProposal(owner(), next.id, { decision: "dismissed" });
    expect(refusal(() => h.service.raiseLimit(owner(), next.id))).toMatchObject({ status: 409, code: "proposal_decided" });
    expect(budgetOf(scout).stepsPerRun).toBe(12);
  });

  it("raises each limit a run can reach: tokens, the time a run takes, and the day's model time", async () => {
    const scout = make("environment-scout", { tokensPerRun: 10_000, runSeconds: 600, modelSecondsPerDay: 60 });
    // One card at a time (M58): each raise is taken from it before the next limit is met.
    const hits = [
      [{ limit: "tokens" }, { field: "tokensPerRun", from: 10_000, to: 15_000 }],
      [{ degraded: "timeout" }, { field: "runSeconds", from: 600, to: 900 }],
      [{ degraded: "budget", usage: { modelMs: 60_000 } }, { field: "modelSecondsPerDay", from: 60, to: 360 }],
    ];
    for (const [flags, raise] of hits) {
      await finishHitting(scout, flags);
      const [card] = openCards(scout);
      expect(card.flags.raise).toEqual(raise);
      h.service.raiseLimit(owner(), card.id);
      expect(openCards(scout)).toEqual([]);
    }
    expect(budgetOf(scout)).toMatchObject({ tokensPerRun: 15_000, runSeconds: 900, modelSecondsPerDay: 360 });
  });

  it("keeps a run that read something like an instruction on a card of its own, beside the rolling one (M58)", async () => {
    const scout = make("environment-scout", { stepsPerRun: 8 });
    await finishHitting(scout, { limit: "steps" });
    // The next run read tool output that looked like an instruction, and met the limit too.
    const run = h.service.startRun(owner(), scout.id, { kind: "manual" });
    const claim = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    h.store.mergeRunFlags(run.id, { injection: true });
    await h.service.runnerFinish(run.id, claim.lease, { outcome: "completed", answer: "Done [T1].", usage: { modelMs: 1_000 }, limitReached: true, limit: "steps" });
    const cards = openCards(scout);
    expect(cards).toHaveLength(2);
    const [rolling, own] = [cards.find((card) => card.flags.health), cards.find((card) => !card.flags.health)];
    expect(rolling.flags.runs).toBe(1);
    expect(own.runId).toBe(run.id);
    expect(own.reason).toMatch(/looked like an instruction/);
  });

  it("offers no raise for the model's context, an answer cut short, a limit at its ceiling, or a day all agents spent together", async () => {
    const scout = make("environment-scout", { stepsPerRun: 20 });
    // Each lands on the agent's one rolling card (M58), and none leaves a raise on it.
    for (const flags of [{ limit: "context" }, { limit: "answer" }, { limit: "steps" }]) {
      await finishHitting(scout, flags);
      expect(openCards(scout)).toHaveLength(1);
      expect(openCards(scout)[0].flags.raise ?? null, JSON.stringify(flags)).toBeNull();
      expect(shown(owner(), openCards(scout)[0]).raise).toBeNull();
    }
    expect(openCards(scout)[0]).toMatchObject({ flags: { health: true, runs: 3 } });
    expect(openCards(scout)[0].reason).toMatch(/^3 runs since \d{4}-\d{2}-\d{2} needed you\. The latest: It reached its limit of 20 tool rounds/);
    // All agents' day is nearer its end than this one's: raising its own would change nothing.
    const watch = make("environment-scout", { modelSecondsPerDay: 3_600 });
    h.state.setSetting(agentsSettingKey, { ...h.state.getSetting(agentsSettingKey), budget: { runsPerDay: 500, modelSecondsPerDay: 40 } });
    await finishHitting(watch, { degraded: "budget", usage: { modelMs: 30_000 } });
    expect(openCards(watch).map((card) => card.flags.raise ?? null)).toEqual([null]);
  });

  it("is only done when the limit was raised on the Build tab since, and raises to the card's figure from one in between", async () => {
    const scout = make("environment-scout", { stepsPerRun: 8 });
    await finishHitting(scout, { limit: "steps" });
    const [card] = openCards(scout);
    const spec = h.service.getAgent(owner(), scout.id).spec;
    h.service.updateAgent(owner(), scout.id, { spec: { ...spec, budget: { ...spec.budget, stepsPerRun: 10 } } });
    expect(shown(owner(), card).raise).toEqual({ field: "stepsPerRun", from: 10, to: 12 });
    h.service.updateAgent(owner(), scout.id, { spec: { ...spec, budget: { ...spec.budget, stepsPerRun: 14 } } });
    expect(shown(owner(), card).raise).toBeNull();
    const versions = h.store.getAgent(scout.id).version;
    expect(h.service.raiseLimit(owner(), card.id)).toMatchObject({ raised: false, from: 14, to: 12 });
    expect(budgetOf(scout).stepsPerRun).toBe(14);
    expect(h.store.getAgent(scout.id).version).toBe(versions);
    expect(openCards(scout)).toEqual([]);
  });

  it("is offered only to whoever may edit the agent, and refused to anyone else", async () => {
    const scout = make("environment-scout", { stepsPerRun: 8 });
    h.service.updateAgent(owner(), scout.id, { spec: { ...h.service.getAgent(owner(), scout.id).spec, audience: ["owner", "operator"] } });
    // An operator's question about the owner's agent: the card is the operator's to see, not to raise.
    const run = await finishHitting(scout, { role: "operator", kind: "ask", limit: "steps" });
    const [card] = openCards(scout);
    expect(card.requestedBy).toBe(run.requestedBy);
    expect(shown(h.caller("operator"), card).raise).toBeNull();
    expect(refusal(() => h.service.raiseLimit(h.caller("operator"), card.id))).toMatchObject({ status: 403 });
    expect(budgetOf(scout).stepsPerRun).toBe(8);
    expect(openCards(scout)).toHaveLength(1);
    expect(refusal(() => h.service.raiseLimit(h.caller("viewer"), card.id))).toMatchObject({ status: 404 });
    // The owner may.
    expect(shown(owner(), card).raise).toEqual({ field: "stepsPerRun", from: 8, to: 12 });
    expect(h.service.raiseLimit(owner(), card.id).raised).toBe(true);
  });

  it("refuses a card that has no limit to raise, whatever its flags say", async () => {
    const scout = make("environment-scout", { stepsPerRun: 8 });
    const planted = (raise, kind = "escalation") => h.store.createProposal({ agentId: scout.id, kind, title: "Planted", reason: "Planted", flags: raise === undefined ? {} : { raise }, forRole: "owner", expiresAt: new Date(h.now().getTime() + 86_400_000).toISOString() });
    for (const raise of [undefined, null, "stepsPerRun", { field: "__proto__", to: 12 }, { field: "constructor", to: 12 }, { field: "context", to: 32_000 }, { field: "stepsPerRun", to: "12" }, { field: "stepsPerRun", to: 12.5 }, { field: "stepsPerRun", to: 21 }, { field: "stepsPerRun" }]) {
      const card = planted(raise);
      expect(shown(owner(), card).raise, JSON.stringify(raise)).toBeNull();
      expect(refusal(() => h.service.raiseLimit(owner(), card.id)), JSON.stringify(raise)).toMatchObject({ status: 400, code: "invalid_decision" });
    }
    expect(refusal(() => h.service.raiseLimit(owner(), planted(undefined, "plan").id))).toMatchObject({ status: 400 });
    expect(refusal(() => h.service.raiseLimit(owner(), "no-such-card"))).toMatchObject({ status: 404 });
    expect(budgetOf(scout).stepsPerRun).toBe(8);
    // An agent deleted since: its card raises nothing.
    const card = planted({ field: "stepsPerRun", to: 12 });
    h.service.deleteAgent(owner(), scout.id);
    expect(shown(owner(), card)?.raise ?? null).toBeNull();
    expect(refusal(() => h.service.raiseLimit(owner(), card.id))).toMatchObject({ status: 404, message: "That agent was deleted" });
  });
});

describe("what an agent's last runs used, against its limits", () => {
  it("is drawn from its last fourteen runs of work, and records each run's tool rounds and how full the context was", async () => {
    const keeper = make("server-keeper");
    // A run the runner carried out: the rounds it took and its largest prompt, against the local context.
    h.service.startRun(owner(), keeper.id, { kind: "ask", question: "Which apps are running?" });
    const ran = await h.runNext();
    expect(ran.usage.rounds).toBeGreaterThanOrEqual(1);
    expect(ran.usage.contextPeak).toBeGreaterThan(1_000);
    expect(ran.usage.contextTokens).toBe(h.state.getSetting("agentsRuntime").contextTokens);
    expect(ran.usage.contextPeak).toBeLessThan(ran.usage.contextTokens);
    for (const rounds of [2, 3, 6]) await finishHitting(keeper, { usage: { rounds, readTokens: rounds * 1_000, completionTokens: 100, contextPeak: rounds * 2_000, contextTokens: 16_384 } });
    await finishHitting(keeper, { limit: "steps", usage: { rounds: 8, readTokens: 9_000, completionTokens: 100, contextPeak: 15_000, contextTokens: 16_384 } });
    // An evaluation is not its work: left out of the figures.
    await finishHitting(keeper, { kind: "eval", usage: { rounds: 20, readTokens: 90_000, contextPeak: 16_000, contextTokens: 16_384 } });
    const { use } = h.service.getAgent(owner(), keeper.id);
    expect(use.runs).toBe(5);
    expect(use.stepsPerRun).toMatchObject({ most: 8, typical: 3, stopped: 1, of: 5 });
    expect(use.tokensPerRun.most).toBe(9_100);
    expect(use.context).toMatchObject({ most: 15_000, size: 16_384, of: 5 });
    // A viewer is shown the row, not the agent's figures.
    const guide = make("house-guide");
    expect(h.service.getAgent(h.caller("viewer"), guide.id).use).toBeUndefined();
  });

  it("sends a figure only when the runner reported a count of it", async () => {
    const keeper = make("server-keeper");
    const run = await finishHitting(keeper, { usage: { rounds: "4", contextPeak: 9_000, contextTokens: -1 } });
    expect(run.usage.rounds).toBeUndefined();
    expect(run.usage.contextPeak).toBeUndefined();
    const huge = await finishHitting(keeper, { usage: { rounds: 1e9, contextPeak: 1e12, contextTokens: 16_384 } });
    expect(huge.usage.rounds).toBe(100);
    expect(huge.usage.contextPeak).toBe(1e7);
  });
});

describe("an agent's row", () => {
  it("carries its last fourteen runs of work, oldest first, with the limit any stopped at", async () => {
    const keeper = make("server-keeper");
    const ids = [];
    for (let index = 0; index < 16; index += 1) {
      h.advance(60_000);
      ids.push((await finishHitting(keeper, index === 15 ? { limit: "tokens" } : {})).id);
    }
    await finishHitting(keeper, { kind: "eval" });
    const row = h.service.overview(owner()).agents.find((agent) => agent.id === keeper.id);
    expect(row.recent.map((run) => run.id)).toEqual(ids.slice(2));
    expect(row.recent.at(-1)).toMatchObject({ kind: "manual", state: "completed", stoppedAt: "tokensPerRun" });
    expect(row.recent[0].stoppedAt).toBeNull();
  });

  it("shows a viewer only the runs they asked", async () => {
    const guide = make("house-guide");
    await finishHitting(guide, { kind: "ask" });
    const asked = await finishHitting(guide, { role: "viewer", kind: "ask" });
    const row = h.service.overview(h.caller("viewer")).agents.find((agent) => agent.id === guide.id);
    expect(row.recent.map((run) => run.id)).toEqual([asked.id]);
  });

  it("offers Delete on an agent made and left as it was, to whoever may edit it, until it is changed or does any work", async () => {
    const rowOf = (caller, agent) => h.service.overview(caller).agents.find((entry) => entry.id === agent.id);
    const untouched = make("server-keeper");
    expect(rowOf(owner(), untouched).neverSetUp).toBe(true);
    expect(rowOf(h.caller("operator"), untouched)?.neverSetUp).toBeUndefined();
    // Its nightly evaluation is not work it was set up for.
    await finishHitting(untouched, { kind: "eval" });
    expect(rowOf(owner(), untouched).neverSetUp).toBe(true);
    // An operator's own agent is theirs to delete.
    const mine = h.service.createAgent(h.caller("operator"), { template: "house-guide" });
    expect(rowOf(h.caller("operator"), mine).neverSetUp).toBe(true);
    // Changed once: set up.
    const changed = make("server-keeper", { stepsPerRun: 6 });
    expect(rowOf(owner(), changed).neverSetUp).toBeUndefined();
    // Asked once: set up, and while it is queued too.
    const asked = make("pihole-watcher");
    h.service.startRun(owner(), asked.id, { kind: "ask", question: "Is blocking on?" });
    expect(rowOf(owner(), asked).neverSetUp).toBeUndefined();
    await h.runNext();
    expect(rowOf(owner(), asked).neverSetUp).toBeUndefined();
  });
});
