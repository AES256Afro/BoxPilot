/**
 * Cards that close themselves (audit 2026-12-27): the alert a card was about cleared, or one of its
 * steps can no longer be carried out. Never one a person has taken up.
 */
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";

let h;
let agent;
beforeEach(async () => {
  h = await createAgentsHarness();
  h.enable();
  agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
});
afterEach(async () => { await h.close(); });

const hourMs = 3_600_000;
const restart = (id) => [{ operationId: "app.action", parameters: { id, action: "restart" } }];
const unhealthy = { "docker.unhealthy:bp-jellyfin": { since: "2026-09-29T09:00:00.000Z", title: "Container bp-jellyfin is unhealthy", notified: true } };
/** A health round that left these alerts standing. */
const round = (ledger) => { h.state.setSetting("healthAlertsState", ledger); h.service.onHealthRound({ active: Object.keys(ledger) }); };
/** The card a run leaves for these steps. `trigger`: what started it. */
async function cardFor(steps, reason, { trigger = { title: "Its schedule" }, kind = "schedule", title = "Fix it" } = {}) {
  h.store.enqueueRun({ agentId: agent.id, version: agent.version, kind, trigger, question: null, requestedBy: null, readRole: "owner", readAs: h.accounts.owner.id });
  const { run, lease } = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
  await h.service.runnerTool(run.id, lease, "plan_propose", JSON.stringify({ title, reason, steps }));
  await h.service.runnerFinish(run.id, lease, { state: "completed", answer: "Proposed." });
  return h.store.listProposals().find((card) => card.runId === run.id && card.kind === "plan");
}
const stateOf = (card) => h.store.getProposal(card.id);

describe("a card about a live alert", () => {
  it("closes an hour after the alert cleared, and says which", async () => {
    round(unhealthy);
    const card = await cardFor(restart("jellyfin"), "The container bp-jellyfin is unhealthy.");
    expect(card.flags.alerts).toEqual([{ key: "docker.unhealthy:bp-jellyfin", title: "Container bp-jellyfin is unhealthy" }]);
    round({});
    h.advance(hourMs / 2);
    round({});
    expect(stateOf(card).state).toBe("open");
    h.advance(hourMs / 2);
    round({});
    expect(stateOf(card)).toMatchObject({ state: "expired", flags: { closed: { reason: "The alert it was about cleared: Container bp-jellyfin is unhealthy." } } });
    expect(h.service.listProposals(h.caller("owner"))).toEqual([]);
    expect(h.state.listAudit(200).some((event) => event.type === "agents.proposal.closed")).toBe(true);
    // Closed is not "expired" in its track record: nobody ignored it.
    expect(h.store.trackRecord(agent.id, "2026-01-01T00:00:00.000Z").cards).toEqual({ closed: 1 });
  });

  it("stays when the alert comes back within the hour, and starts counting again", async () => {
    round(unhealthy);
    const card = await cardFor(restart("jellyfin"), "bp-jellyfin is unhealthy.");
    round({});
    h.advance(hourMs * 0.9);
    round(unhealthy);
    h.advance(hourMs * 0.9);
    round({});
    expect(stateOf(card).state).toBe("open");
    h.advance(hourMs);
    round({});
    expect(stateOf(card).state).toBe("expired");
  });

  it("is told by its words, or by the alert that started its run when they name nothing; another problem's card stays", async () => {
    round(unhealthy);
    const update = await cardFor([{ operationId: "app.update", parameters: { id: "jellyfin" } }], "A new version is out.");
    expect(update.flags.alerts).toBeUndefined();
    const started = await cardFor(restart("jellyfin"), "A restart usually helps.", { kind: "event", trigger: { title: "Container bp-jellyfin is unhealthy", event: "health.alert", subject: "docker.unhealthy:bp-jellyfin" } });
    expect(started.flags.alerts?.map((alert) => alert.key)).toEqual(["docker.unhealthy:bp-jellyfin"]);
    round({}); h.advance(2 * hourMs); round({});
    expect(stateOf(update).state).toBe("open");
    expect(stateOf(started).state).toBe("expired");
  });

  it("stays when a person has staged its step", async () => {
    round(unhealthy);
    const card = await cardFor(restart("jellyfin"), "bp-jellyfin is unhealthy.");
    const job = h.state.createJob({ id: randomUUID(), type: "op:app.action", title: "Restart", parameters: { id: "jellyfin", action: "restart" }, risk: "low", createdBy: h.accounts.owner.id, state: "awaiting_approval" });
    h.service.stageProposalStep(h.caller("owner"), card.id, 0, { jobId: job.id });
    round({}); h.advance(2 * hourMs); round({});
    expect(stateOf(card).state).toBe("open");
  });
});

describe("a card looked at again", () => {
  it("closes when its app is gone or the owner stopped it, and stays when the apps could not be read", async () => {
    const card = await cardFor(restart("jellyfin"), "It is slow.");
    const inspect = h.helperAnswers["app.inspect"];
    h.helperAnswers["app.inspect"] = () => { throw new Error("busy"); };
    h.advance(7 * hourMs);
    await h.service.tick();
    expect(stateOf(card).state).toBe("open");
    h.helperAnswers["app.inspect"] = () => { const answer = inspect({}); return { ...answer, applications: answer.applications.filter((app) => app.id !== "jellyfin") }; };
    h.advance(7 * hourMs);
    await h.service.tick();
    expect(stateOf(card)).toMatchObject({ state: "expired", flags: { closed: { reason: expect.stringMatching(/^It can no longer be carried out as written: no app called "jellyfin" is installed here/) } } });
  });

  it("is titled by its steps when the model had titled it, its words kept as the reason", async () => {
    const old = h.store.createProposal({ agentId: agent.id, source: "agent", kind: "plan", title: "Backup the media drive", reason: "It is failing.", steps: [{ operationId: "backup.sync", title: "Copy backups to the backup drive", parameters: {} }], forRole: "owner", expiresAt: new Date(h.now().getTime() + 7 * 24 * hourMs).toISOString() });
    await h.service.tick();
    expect(stateOf(old)).toMatchObject({ state: "open", title: "Copy backups to the backup drive", reason: "Backup the media drive: It is failing." });
    // A second look changes nothing more.
    h.advance(7 * hourMs);
    await h.service.tick();
    expect(stateOf(old).reason).toBe("Backup the media drive: It is failing.");
  });
});
