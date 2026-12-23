import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAnthropicProvider } from "../../packages/harness/src/providers/anthropic.mjs";
import { fakeClaude, fixture } from "../../packages/harness/test/anthropic-wire.mjs";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { createGateway } from "../model-gateway/gateway.mjs";
import { createLedger } from "../model-gateway/ledger.mjs";
import { createAgentsCloud } from "./cloud.mjs";

/*
 * A run on Claude, end to end (M45.3): the real agents service and runner, the real gateway's
 * handler, and Claude's SDK against a scripted wire. The house's names leave as stand-ins and come
 * back in the answer; the cost is counted twice and recorded on the run; the local model is never
 * asked; and an agent that may not use Claude, or a month spent, runs locally and says why.
 */

let h;
let wire;
let cloud;
let ledgerText;

/** Claude's answers for one run: a tool call for the drive, then the answer naming the host. */
function script(answer = "host-1's media drive is 68% full.") {
  const call = fixture("tool-call");
  return [{ ...call, content: [call.content[0], { type: "tool_use", id: "toolu_storage_1", name: "apps_status", input: {} }] }, { ...fixture("answer"), content: [fixture("answer").content[0], { type: "text", text: answer }] }];
}

async function setUp({ capUsd = 20, spentUsd = 0, steps = script() } = {}) {
  wire = fakeClaude(steps);
  ledgerText = JSON.stringify({ month: "2026-09", spentUsd: 0, calls: 0 });
  const ledger = createLedger({ file: "/spend.json", now: () => Date.parse("2026-09-29T10:00:00Z"), read: async () => ledgerText, write: async (_file, text) => { ledgerText = text; } });
  const gateway = createGateway({ provider: createAnthropicProvider({ client: wire.client }), ledger, settings: async () => ({ capUsd }) });
  const client = { status: async () => ({ connected: true }), chat: async (request) => { const reply = await gateway.handle({ version: 1, id: 1, op: "chat", request }); if (!reply.ok) throw Object.assign(new Error(reply.error), { code: reply.code }); return reply.result; } };
  // The cloud module needs the harness's state store, so the service is given one that asks for it later.
  let real = null;
  const lazy = new Proxy({}, { get: (_target, key) => real[key] });
  h = await createAgentsHarness({ serviceOptions: { cloud: lazy, houseNamesFor: () => ({ hosts: ["testbox"], domains: [], users: ["jamie"] }) } });
  cloud = createAgentsCloud({ state: h.state, gateway: client, now: () => h.now().getTime() });
  real = cloud;
  cloud.connected({ capUsd }, { actorId: h.accounts.owner.id });
  if (spentUsd) h.state.setSetting("agentsCloudSpend", { month: "2026-09", spentUsd, calls: 3 });
  await h.enable();
}

afterEach(async () => { await h?.close(); h = null; });

const onClaude = (agent, changes = {}) => h.service.updateAgent(h.caller("owner"), agent.id, { spec: { ...h.service.getAgent(h.caller("owner"), agent.id).spec, model: { thinking: false, route: "claude", dataPolicy: "redacted", claudeForViewers: false, ...changes } } });
const ask = (agent, role, question) => h.service.startRun(h.caller(role), agent.id, { kind: "ask", question });
/** A document every run of an agent that reads documents recalls, pinned, with words that must not leave unless allowed. */
const pinnedDocument = () => {
  const document = h.service.addDocument(h.caller("owner"), { title: "Media drive notes", text: "The media drive holds the films; the spare key is under the blue pot by the door." });
  h.service.pinDocument(h.caller("owner"), document.id, true);
};

describe("a run on Claude", () => {
  beforeEach(async () => { await setUp(); });

  it("is offered no finding from an agent kept on the local model, and the trace says so (M48.3)", async () => {
    const keeper = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(keeper);
    // With Claude connected a new agent routes "auto"; this one is kept on the local model on purpose.
    const auditor = h.service.createAgent(h.caller("owner"), { template: "backup-auditor" });
    h.service.updateAgent(h.caller("owner"), auditor.id, { spec: { ...h.service.getAgent(h.caller("owner"), auditor.id).spec, model: { thinking: false, route: "local", dataPolicy: "redacted", claudeForViewers: false } } });
    const inAnHour = new Date(h.now().getTime() + 3_600_000).toISOString();
    h.store.writeFinding(auditor.id, { kind: "routine", title: "Backups that restore", readRole: "owner", freshUntil: inAnHour, body: "Vaultwarden has no backup.", source: { agentId: auditor.id, agentName: "Backup Auditor", kind: "routine" } });
    ask(keeper, "owner", "Which apps have no backup?");
    const claim = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(claim.findings).toEqual([]);
    expect(claim.messages.map((message) => message.content).join("\n")).not.toMatch(/Vaultwarden/);
    const steps = h.service.getRun(h.caller("owner"), claim.run.id).steps;
    expect(steps.find((step) => step.kind === "system" && step.name === "findings")?.flags?.detail).toMatch(/^1 finding was not offered: its agent stays on the local model, so nothing of theirs goes to Claude\.$/);
    await h.service.runnerFinish(claim.run.id, claim.lease, { outcome: "completed", answer: "None that I can see.", usage: { modelMs: 1_000 } });
    // An agent that may itself go to Claude shares as before.
    onClaude(auditor);
    ask(keeper, "owner", "Which apps have no backup at all?");
    const second = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0].text).toMatch(/Vaultwarden has no backup/);
  });

  const keptLocal = (template, name) => {
    const agent = h.service.createAgent(h.caller("owner"), { template, ...(name ? { name } : {}) });
    h.service.updateAgent(h.caller("owner"), agent.id, { spec: { ...h.service.getAgent(h.caller("owner"), agent.id).spec, model: { thinking: false, route: "local", dataPolicy: "redacted", claudeForViewers: false } } });
    return h.service.getAgent(h.caller("owner"), agent.id);
  };
  const modelStep = (runId) => h.store.listSteps(runId).filter((step) => step.kind === "system" && step.name === "model").at(-1);

  it("recalls no shared note of an agent kept on the local model", async () => {
    const keeper = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(keeper);
    const writer = keptLocal("doc-writer");
    h.store.writeNote(writer.id, { title: "Media drive", body: "The media drive is the blue one under the stairs.", readRole: "viewer", shared: true });
    ask(keeper, "owner", "Where is the media drive?");
    const claim = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(claim.runtime.driver).toBe("claude");
    expect(JSON.stringify(claim.messages)).not.toMatch(/under the stairs/);
    await h.service.runnerFinish(claim.run.id, claim.lease, { outcome: "completed", answer: "I do not know.", usage: { modelMs: 1 } });
    onClaude(writer);
    ask(keeper, "owner", "Where is the media drive kept?");
    expect(JSON.stringify((await h.service.runnerNext(h.runnerId, { waitMs: 0 })).messages)).toMatch(/under the stairs/);
  });

  it("runs on the local model when it is given the answer of an agent kept there, or asked about its work", async () => {
    const keeper = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(keeper);
    const auditor = keptLocal("backup-auditor");
    h.store.writeFinding(auditor.id, { kind: "routine", title: "Backups that restore", readRole: "owner", freshUntil: new Date(h.now().getTime() + 3_600_000).toISOString(), body: "Vaultwarden has no backup.", source: { agentId: auditor.id, agentName: auditor.name, kind: "routine", runId: null } });
    ask(keeper, "owner", "Which apps have no backup?");
    const first = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(first.runtime.driver).toBe("claude");
    // Its finding is not handed over in place of a run: the specialist runs, on the local model.
    const handed = await h.service.runnerTool(first.run.id, first.lease, "agents_handoff", { agent: auditor.name, task: "Which apps have no backup that restores?" });
    expect(handed.content).not.toMatch(/Vaultwarden/);
    await h.service.runnerFinish(first.run.id, first.lease, { outcome: "completed", answer: "I asked.", usage: { modelMs: 1 } });
    const specialist = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(specialist.runtime.driver).not.toBe("claude");
    await h.service.runnerFinish(specialist.run.id, specialist.lease, { outcome: "completed", answer: "Vaultwarden has none.", usage: { modelMs: 1 } });
    const followUp = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(followUp.run.kind).toBe("continue");
    expect(followUp.runtime.driver).not.toBe("claude");
    expect(followUp.router).toBeUndefined();
    expect(JSON.stringify(followUp.messages)).toMatch(/Vaultwarden has none/);
    expect(modelStep(followUp.run.id).output).toBe(`It is given the answer of ${auditor.name}, which stays on the local model: this run uses the local model.`);
    await h.service.runnerFinish(followUp.run.id, followUp.lease, { outcome: "completed", answer: "Vaultwarden.", usage: { modelMs: 1 } });

    h.service.startRun(h.caller("owner"), keeper.id, { kind: "ask", question: "Explain this", about: { runId: specialist.run.id } });
    const about = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(about.runtime.driver).not.toBe("claude");
    expect(modelStep(about.run.id).output).toMatch(/^It is asked about the work of .* which stays on the local model/);
  });

  it("keeps an answer that repeats a local agent out of what later runs on Claude read", async () => {
    const keeper = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(keeper);
    const auditor = keptLocal("backup-auditor");
    const next = () => h.service.runnerNext(h.runnerId, { waitMs: 0 });
    const finish = (claim, answer) => h.service.runnerFinish(claim.run.id, claim.lease, { outcome: "completed", answer, usage: { modelMs: 1 } });
    ask(keeper, "owner", "Which apps have no backup?");
    const first = await next();
    await h.service.runnerTool(first.run.id, first.lease, "agents_handoff", { agent: auditor.name, task: "Which apps have no backup that restores?" });
    await finish(first, "I asked.");
    await finish(await next(), "Vaultwarden has none since the blue drive died.");
    const followUp = await next();
    await h.service.runnerTool(followUp.run.id, followUp.lease, "notes_write", { title: "Backups", body: "Vaultwarden has none since the blue drive died." });
    await finish(followUp, "Vaultwarden has none since the blue drive died.");
    expect(h.store.getRun(followUp.run.id).flags.localWords).toBe(auditor.name);

    // The next question of the same conversation is on Claude, and reads that there was an answer, not which.
    ask(keeper, "owner", "And what should I do about it?");
    const second = await next();
    expect(second.runtime.driver).toBe("claude");
    expect(JSON.stringify(second)).not.toMatch(/blue drive died/);
    expect(JSON.stringify(second.messages)).toMatch(/kept on the local model, so the answer is not repeated here/);
    await finish(second, "Back it up.");

    // A question about that follow-up is a question about the local agent's words.
    h.service.startRun(h.caller("owner"), keeper.id, { kind: "ask", question: "Explain this", about: { runId: followUp.run.id } });
    const about = await next();
    expect(about.runtime.driver).not.toBe("claude");
    expect(modelStep(about.run.id).output).toBe(`It is asked about the work of ${auditor.name}, which stays on the local model: this run uses the local model.`);
  });

  it("keeps a follow-up on the local model when its first run ran there alone, with the documents", async () => {
    pinnedDocument();
    const keeper = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(keeper);
    const auditor = h.service.createAgent(h.caller("owner"), { template: "backup-auditor" });
    onClaude(auditor);
    h.state.setSetting("agentsCloudSpend", { month: "2026-09", spentUsd: 20, calls: 3 });
    ask(keeper, "owner", "What is on the media drive?");
    const first = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(first.runtime.driver).not.toBe("claude");
    await h.service.runnerTool(first.run.id, first.lease, "agents_handoff", { agent: auditor.name, task: "Is the media drive backed up?" });
    await h.service.runnerFinish(first.run.id, first.lease, { outcome: "completed", answer: "The key is under the blue pot.", usage: { modelMs: 1 } });
    // The month's cap is raised before the specialist and the follow-up run.
    h.state.setSetting("agentsCloudSpend", { month: "2026-09", spentUsd: 0, calls: 0 });
    const specialist = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(specialist.runtime.driver).toBe("claude");
    await h.service.runnerFinish(specialist.run.id, specialist.lease, { outcome: "completed", answer: "Yes.", usage: { modelMs: 1 } });
    const followUp = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
    expect(followUp.run.kind).toBe("continue");
    expect(followUp.runtime.driver).not.toBe("claude");
    expect(modelStep(followUp.run.id).output).toMatch(/^Its first run was on the local model alone/);
  });

  it("sends the house's names as stand-ins, turns the answer back, and never asks the local model", async () => {
    const agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(agent);
    ask(agent, "owner", "jamie asks: how full is the media drive on testbox at 192.168.1.20?");
    const run = await h.runNext();
    expect(run.state).toBe("completed");
    expect(run.answer).toContain("testbox's media drive is 68% full.");
    const sent = JSON.stringify(wire.requests.map((request) => request.body));
    expect(sent).not.toMatch(/testbox|jamie|192\.168\.1\.20/);
    expect(sent).toMatch(/host-1/);
    expect(sent).toMatch(/user-1/);
    expect(h.fake.prompts()).toEqual([]);
    expect(run.steps.find((step) => step.kind === "system" && step.name === "model").output).toMatch(/On claude-opus-5-5 through the model gateway.*stand-ins/);
  });

  it("records the model and the cost on the run, counted by BoxPilot and by the gateway", async () => {
    const agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(agent);
    ask(agent, "owner", "Which apps are running?");
    const run = await h.runNext();
    expect(run.usage).toMatchObject({ route: "claude", model: "claude-opus-5-5", cloudCalls: 2 });
    expect(run.usage.costUsd).toBeGreaterThan(0);
    expect(cloud.spend().spentUsd).toBeCloseTo(run.usage.costUsd, 6);
    expect(JSON.parse(ledgerText).spentUsd).toBeCloseTo(run.usage.costUsd, 6);
  });

  it("keeps the owner's documents on the box unless the agent names them", async () => {
    pinnedDocument();
    const agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(agent);
    ask(agent, "owner", "What is on the media drive?");
    const run = await h.runNext();
    expect(JSON.stringify(wire.requests.map((request) => request.body))).not.toMatch(/blue pot/);
    expect(run.steps.find((step) => step.kind === "system" && step.name === "model").output).toMatch(/Your documents stay on this server/);
  });

  it("sends the owner's documents when the agent says so by name", async () => {
    pinnedDocument();
    const agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(agent, { claudeReadsDocuments: true });
    ask(agent, "owner", "What is on the media drive?");
    await h.runNext();
    expect(JSON.stringify(wire.requests.map((request) => request.body))).toMatch(/blue pot/);
  });

  it("sends the text as it is when the agent's data policy says so", async () => {
    const agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(agent, { dataPolicy: "as-is" });
    ask(agent, "owner", "How is testbox?");
    await h.runNext();
    expect(JSON.stringify(wire.requests[0].body)).toMatch(/testbox/);
  });
});

describe("a run that may not use Claude", () => {
  it("runs locally when a viewer asks an agent that keeps viewers' words on the box", async () => {
    await setUp();
    const agent = h.service.createAgent(h.caller("owner"), { template: "it-support" });
    onClaude(agent);
    ask(agent, "viewer", "How do I restore an app from a backup?");
    const run = await h.runNext();
    expect(wire.requests).toHaveLength(0);
    expect(h.fake.prompts().length).toBeGreaterThan(0);
    expect(run.steps.find((step) => step.kind === "system" && step.name === "model").output).toMatch(/viewer.*local model/);
  });

  it("runs locally when this month's cap is spent", async () => {
    await setUp({ capUsd: 5, spentUsd: 5 });
    const agent = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    onClaude(agent);
    ask(agent, "owner", "Which apps are running?");
    const run = await h.runNext();
    expect(wire.requests).toHaveLength(0);
    expect(run.steps.find((step) => step.kind === "system" && step.name === "model").output).toMatch(/cap of \$5 for Claude is spent: this run uses the local model/);
  });
});
