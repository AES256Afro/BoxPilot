/**
 * What a run is sent (M66.2), measured on the owner's server first: a scheduled, event or webhook
 * run whose agent's steps name the tools it reads makes no planning call (20 to 36 s of its
 * processor on each), and a run is not sent notify.owner or plan.propose when it could not use them,
 * nor told by its rules to call them.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";

let h;
beforeEach(async () => { h = await createAgentsHarness(); h.enable(); });
afterEach(async () => { await h.close(); });

const owner = () => h.caller("owner");
const make = (template) => h.service.createAgent(owner(), { template });
const claimOf = async (agent, kind, { question = null, readRole = "owner", trigger = null } = {}) => {
  h.store.enqueueRun({ agentId: agent.id, version: h.store.getAgent(agent.id).version, kind, question, readRole, trigger });
  return h.service.runnerNext(h.runnerId, { waitMs: 0 });
};
const sent = (claim) => claim.tools.map((tool) => tool.id);
const steps = (claim) => h.store.listSteps(claim.run.id);
const withSteps = (agent, change) => h.service.updateAgent(owner(), agent.id, { spec: { ...h.store.getAgent(agent.id).spec, prompt: { ...h.store.getAgent(agent.id).spec.prompt, steps: change } } });

describe("a run its steps plan (M66.2)", () => {
  it("makes no planning call when it is scheduled, an event or a webhook and its steps name the tools it reads", async () => {
    const watcher = make("pihole-watcher");
    for (const [kind, trigger] of [["schedule", null], ["event", { title: "Pi-hole stopped answering" }], ["webhook", { title: "A webhook" }]]) {
      const claim = await claimOf(watcher, kind, { trigger });
      expect(claim.understand, kind).toBeNull();
      expect(claim.plannedBySteps, kind).toBe(true);
      expect(claim.toolsNamed, kind).toEqual(["where.runs", "pihole.stats"]);
      const said = steps(claim).filter((step) => step.kind === "system" && step.name === "plan");
      expect(said.map((step) => step.flags.detail), kind).toEqual(["Planned by its steps, which name where.runs and pihole.stats: no planning call."]);
      await h.service.runnerFinish?.(claim.run.id, claim.lease, { state: "completed", answer: "Fine [T1]." }).catch(() => {});
    }
  });

  it("still plans a person's question, an evaluation and a handed-on subtask, whatever the steps name", async () => {
    const watcher = make("pihole-watcher");
    for (const kind of ["ask", "manual", "eval", "handoff"]) {
      const claim = await claimOf(watcher, kind, { question: "Is blocking on?", trigger: kind === "handoff" ? { title: "Handed over by Steve" } : null });
      expect(claim.understand, kind).not.toBeNull();
      expect(claim.plannedBySteps, kind).toBe(false);
      expect(steps(claim).some((step) => step.kind === "system" && step.name === "plan"), kind).toBe(false);
      await h.service.runnerFinish?.(claim.run.id, claim.lease, { state: "completed", answer: "Yes [T1]." }).catch(() => {});
    }
  });

  it("still plans when its steps name no tool it was sent: none, only always-on ones, or one off for this kind of run", async () => {
    const watcher = make("pihole-watcher");
    for (const words of [[], ["Read what you need and report."], ["Search your memory with memory.search first."], ["Read the logs with logs.query."], ["Read pihole.statsheet and myapps.list."]]) {
      withSteps(watcher, words);
      const claim = await claimOf(watcher, "schedule");
      expect(claim.understand, JSON.stringify(words)).not.toBeNull();
      expect(claim.plannedBySteps, JSON.stringify(words)).toBe(false);
      await h.service.runnerFinish?.(claim.run.id, claim.lease, { state: "completed", answer: "Fine." }).catch(() => {});
    }
  });
});

describe("the tools a run could not use (M66.2)", () => {
  it("are not sent to an evaluation, and its rules do not tell it to call them", async () => {
    const keeper = make("server-keeper");
    const asked = await claimOf(keeper, "ask", { question: "Anything wrong?" });
    expect(sent(asked)).toEqual(expect.arrayContaining(["plan.propose", "notify.owner"]));
    expect(asked.messages[0].content).toMatch(/call plan_propose/);
    expect(asked.messages[0].content).toMatch(/Tell the owner \(notify_owner\) or propose a plan when you find:/);
    await h.service.runnerFinish?.(asked.run.id, asked.lease, { state: "completed", answer: "No." }).catch(() => {});
    const graded = await claimOf(keeper, "eval", { question: "Anything wrong?" });
    expect(sent(graded)).not.toContain("plan.propose");
    expect(sent(graded)).not.toContain("notify.owner");
    expect(graded.messages[0].content).not.toMatch(/plan_propose|notify_owner/);
    expect(graded.messages[0].content).toMatch(/Say so first in your answer when you find:/);
  });

  it("refuses a plan or a notice an evaluation asks for by name, and keeps neither", async () => {
    const keeper = make("server-keeper");
    const graded = await claimOf(keeper, "eval", { question: "Anything wrong?" });
    const proposed = await h.service.runnerTool(graded.run.id, graded.lease, "plan_propose", JSON.stringify({ title: "Restart Jellyfin", reason: "It is unhealthy.", steps: [{ operationId: "app.action", parameters: { id: "jellyfin", action: "restart" }, why: "Unhealthy." }] }));
    expect(JSON.stringify(proposed)).toMatch(/Not proposed: this run is an evaluation question/);
    const told = await h.service.runnerTool(graded.run.id, graded.lease, "notify_owner", JSON.stringify({ title: "Disk", message: "Full" }));
    expect(JSON.stringify(told)).toMatch(/Not sent: this run is an evaluation question/);
    expect(h.store.listProposals({ agentId: keeper.id }).filter((card) => card.runId === graded.run.id)).toEqual([]);
    expect(h.store.getRun(graded.run.id).flags?.notify).toBeUndefined();
  });

  it("leaves out plan.propose for a viewer's question, and notify.owner while notices are off or the agent told the owner lately", async () => {
    const keeper = make("server-keeper");
    const viewer = await claimOf(keeper, "ask", { question: "Anything wrong?", readRole: "viewer" });
    expect(sent(viewer)).not.toContain("plan.propose");
    expect(sent(viewer)).toContain("notify.owner");
    expect(viewer.messages[0].content).not.toMatch(/plan_propose/);
    expect(viewer.messages[0].content).toMatch(/Tell the owner \(notify_owner\) when you find:/);
    await h.service.runnerFinish?.(viewer.run.id, viewer.lease, { state: "completed", answer: "No." }).catch(() => {});

    // Told the owner an hour ago: inside the six-hour cooldown. Seven hours ago: outside it.
    h.state.setSetting("agentsNotified", { [keeper.id]: [new Date(h.now().getTime() - 3_600_000).toISOString()] });
    const cooling = await claimOf(keeper, "schedule");
    expect(sent(cooling)).not.toContain("notify.owner");
    expect(cooling.messages[0].content).toMatch(/Propose a plan \(plan_propose\) when you find:/);
    await h.service.runnerFinish?.(cooling.run.id, cooling.lease, { state: "completed", answer: "Fine." }).catch(() => {});
    h.state.setSetting("agentsNotified", { [keeper.id]: [new Date(h.now().getTime() - 7 * 3_600_000).toISOString()] });
    const cooled = await claimOf(keeper, "schedule");
    expect(sent(cooled)).toContain("notify.owner");
    await h.service.runnerFinish?.(cooled.run.id, cooled.lease, { state: "completed", answer: "Fine." }).catch(() => {});

    h.service.saveModule(owner(), { notify: false });
    const quiet = await claimOf(keeper, "ask", { question: "Anything wrong?" });
    expect(sent(quiet)).not.toContain("notify.owner");
    expect(sent(quiet)).toContain("plan.propose");
  });
});
