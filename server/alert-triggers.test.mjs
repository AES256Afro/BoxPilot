/**
 * Automations that react (M64): when a health condition turns bad, the flows armed for it run, once
 * for each new finding, within a cooldown and a daily cap, and never on evidence the round lacked.
 */
import { describe, expect, it } from "vitest";
import { alertTriggerLimits, alertTriggerRefusal, alertTriggers, createAlertTriggers } from "./alert-triggers.mjs";
import { createFlowService } from "./flows.mjs";

function harness({ flows: armed = [{ id: "tidy", triggerAlert: "storage.root.full", enabled: true }], fireAnswer = "started" } = {}) {
  const settings = new Map();
  let clock = Date.parse("2026-12-04T10:00:00Z");
  const fired = [];
  const skipped = [];
  const store = {
    getSetting: (key, fallback) => (settings.has(key) ? settings.get(key) : fallback),
    setSetting: (key, value) => settings.set(key, structuredClone(value)),
    listFlows: () => armed,
  };
  const flows = {
    fireForAlert: (id, words) => { fired.push({ id, words }); return typeof fireAnswer === "function" ? fireAnswer(id) : fireAnswer; },
    noteSkip: (id, reason, options = {}) => { skipped.push({ id, reason, tell: options.tell === true }); return true; },
  };
  const triggers = createAlertTriggers({ store, flows, now: () => new Date(clock) });
  return { triggers, fired, skipped, settings, armed, advance: (ms) => { clock += ms; } };
}

describe("a flow armed for a health condition", () => {
  it("runs when the condition turns bad, not again while it stands, and again when it returns", () => {
    const { triggers, fired, advance } = harness();
    expect(triggers.round({ active: ["storage.root.full"] })).toEqual(["tidy"]);
    expect(fired).toEqual([{ id: "tidy", words: "the root disk is nearly full" }]);
    advance(2 * 60 * 60_000);
    expect(triggers.round({ active: ["storage.root.full"] })).toEqual([]);
    expect(triggers.round({ active: [] })).toEqual([]);
    expect(triggers.round({ active: ["storage.root.full"] })).toEqual(["tidy"]);
    expect(fired).toHaveLength(2);
  });

  it("matches its condition's whole name, and a second finding of it while the first stands", () => {
    const { triggers, fired, advance } = harness({ flows: [{ id: "full", triggerAlert: "storage.mount.full", enabled: true }] });
    triggers.round({ active: ["storage.mount.fullish:/mnt/a", "storage.root.full", "x:storage.mount.full"] });
    expect(fired).toEqual([]);
    triggers.round({ active: ["storage.mount.full:/mnt/a"] });
    advance(2 * 60 * 60_000);
    triggers.round({ active: ["storage.mount.full:/mnt/a", "storage.mount.full:/mnt/b"] });
    expect(fired.map((entry) => entry.id)).toEqual(["full", "full"]);
  });

  it("waits out its cooldown without telling anyone, and holds at the day's cap, told once", () => {
    const { triggers, fired, skipped, advance } = harness();
    triggers.round({ active: ["storage.root.full"] });
    triggers.round({ active: [] });
    advance(10 * 60_000);
    triggers.round({ active: ["storage.root.full"] });
    expect(fired).toHaveLength(1);
    expect(skipped).toEqual([{ id: "tidy", reason: expect.stringMatching(/less than 60 minutes ago/), tell: false }]);
    for (let index = 0; index < alertTriggerLimits.maxRuns + 2; index += 1) {
      triggers.round({ active: [] });
      advance(alertTriggerLimits.cooldownMs);
      triggers.round({ active: ["storage.root.full"] });
    }
    expect(fired).toHaveLength(alertTriggerLimits.maxRuns);
    expect(skipped.at(-1)).toEqual({ id: "tidy", reason: expect.stringMatching(/already ran 6 times in a day/), tell: true });
    // A day after the first run, it may run again.
    advance(alertTriggerLimits.windowMs);
    triggers.round({ active: [] });
    triggers.round({ active: ["storage.root.full"] });
    expect(fired).toHaveLength(alertTriggerLimits.maxRuns + 1);
  });

  it("runs once the cooldown is over for a condition that came back inside it and still stands", () => {
    const { triggers, fired, advance } = harness();
    triggers.round({ active: ["storage.root.full"] });
    triggers.round({ active: [] });
    advance(10 * 60_000);
    triggers.round({ active: ["storage.root.full"] });
    expect(fired).toHaveLength(1);
    advance(alertTriggerLimits.cooldownMs);
    triggers.round({ active: ["storage.root.full"] });
    expect(fired).toHaveLength(2);
    // Run for now: standing on is not a reason to run again.
    advance(2 * alertTriggerLimits.cooldownMs);
    triggers.round({ active: ["storage.root.full"] });
    expect(fired).toHaveLength(2);
  });

  it("reads missing evidence as nothing known: no clearing, no return, no run", () => {
    const { triggers, fired, advance } = harness({ flows: [{ id: "smart", triggerAlert: "storage.smart", enabled: true }] });
    triggers.round({ active: ["storage.smart:/dev/sda"] });
    // The SMART read timed out: the condition is not in this round's list, but nothing says it cleared.
    // Past the cooldown, so only the missing evidence can keep it from running again.
    advance(2 * alertTriggerLimits.cooldownMs);
    triggers.round({ active: [], availability: { "storage.smart": false } });
    triggers.round({ active: ["storage.smart:/dev/sda"] });
    expect(fired).toHaveLength(1);
  });

  it("does not run while paused, nor for what began while it was paused once resumed", () => {
    const { triggers, fired, armed } = harness();
    armed[0].enabled = false;
    triggers.round({ active: ["storage.root.full"] });
    armed[0].enabled = true;
    triggers.round({ active: ["storage.root.full"] });
    expect(fired).toEqual([]);
  });

  it("does not count a run that did not start, and forgets flows no longer armed", () => {
    const { triggers, settings, armed, advance } = harness({ fireAnswer: "busy" });
    triggers.round({ active: ["storage.root.full"] });
    expect(settings.get("alertTriggerState").tidy.fires).toEqual([]);
    armed.push({ id: "other", triggerAlert: "not.a.condition", enabled: true }, { id: "plain", triggerAlert: null, enabled: true });
    advance(1000);
    triggers.round({ active: ["storage.root.full", "not.a.condition"] });
    expect(Object.keys(settings.get("alertTriggerState"))).toEqual(["tidy"]);
    armed.splice(0, 1);
    triggers.round({ active: [] });
    expect(settings.get("alertTriggerState")).toEqual({});
  });

  it("survives a saved state it did not write", () => {
    const { triggers, settings, fired } = harness();
    settings.set("alertTriggerState", { tidy: { seen: "storage.root.full", fires: [7, "not a date"] } });
    triggers.round({ active: ["storage.root.full"] });
    expect(fired).toHaveLength(1);
    settings.set("alertTriggerState", "junk");
    expect(() => triggers.round({ active: [] })).not.toThrow();
  });
});

describe("the refusal, alone", () => {
  const now = Date.parse("2026-12-04T10:00:00Z");
  it("is null with no recent runs, a cooldown just after one, and the cap after a day's worth", () => {
    expect(alertTriggerRefusal({ fires: [], now })).toBeNull();
    expect(alertTriggerRefusal({ fires: [new Date(now - 5 * 60_000).toISOString()], now })).toMatchObject({ tell: false });
    expect(alertTriggerRefusal({ fires: [new Date(now - 2 * 60 * 60_000).toISOString()], now })).toBeNull();
    const day = Array.from({ length: 6 }, (_, index) => new Date(now - (index + 2) * 60 * 60_000).toISOString());
    expect(alertTriggerRefusal({ fires: day, now })).toMatchObject({ tell: true });
  });
});

/** The flow service's side: what can be armed, and that a firing runs through the creator's door. */
function flowStore() {
  const flows = new Map();
  const jobs = new Map();
  const audits = [];
  return {
    flows, jobs, audits,
    createFlow(fields) {
      const flow = { id: `flow-${flows.size + 1}`, lastResult: null, lastJobIds: [], enabled: true, triggerFlowId: null, triggerDrive: null, triggerAlert: null, frequency: null, nextDueAt: null, ...fields };
      flows.set(flow.id, flow);
      return flow;
    },
    getFlow: (id) => flows.get(id) ?? null,
    listFlows: () => [...flows.values()],
    updateFlow(id, changes) { const flow = flows.get(id); for (const [key, value] of Object.entries(changes)) if (value !== undefined) flow[key] = value; return flow; },
    markFlowRun(id, { result, jobIds }) { Object.assign(flows.get(id), { lastResult: result, lastJobIds: jobIds }); },
    getJob: (id) => jobs.get(id) ?? null,
    getSetting: () => null,
    findOwnerById: (id) => ({ id, username: id, role: id.startsWith("viewer") ? "viewer" : "owner" }),
    listFlowsTriggeredBy: () => [],
    recordAudit: (event, detail) => audits.push({ event, ...detail }),
  };
}

function quickJobs(store) {
  const calls = [];
  return {
    calls,
    async createOperationJob(operationId, parameters, actorId, { role }) {
      const job = { id: `job-${calls.length + 1}`, state: "awaiting_approval", createdBy: actorId };
      calls.push({ operationId, actorId, role });
      store.jobs.set(job.id, job);
      return job;
    },
    async approveAndStart(jobId) { store.jobs.get(jobId).state = "completed"; },
    async effectiveRisk(operationId) { return operationId === "docker.prune" ? "medium" : "low"; },
    cancelJob: () => {},
  };
}

const tidy = [{ operationId: "docker.prune", parameters: {} }];

describe("arming a flow for a condition", () => {
  it("takes a condition from the list and nothing else, and not on a drive's flow", async () => {
    const store = flowStore();
    const service = createFlowService({ store, jobs: quickJobs(store), pollMs: 2 });
    const armed = await service.create({ name: "Tidy when full", steps: tidy, createdBy: "owner-1", triggerAlert: "storage.root.full" });
    expect(armed.triggerAlert).toBe("storage.root.full");
    // An automation's own failure is not on the list: a flow that ran because another failed could loop.
    for (const refused of ["flow.failed", "storage.mount.detached", "__proto__", 7, ""]) {
      await expect(service.create({ name: "x", steps: tidy, createdBy: "owner-1", triggerAlert: refused })).rejects.toThrow(/choose a condition/);
    }
    await expect(service.create({ name: "x", steps: [{ operationId: "storage.remount", parameters: { name: "data" } }], createdBy: "owner-1", triggerDrive: "data", triggerAlert: "storage.root.full" })).rejects.toThrow();
    const updated = await service.update(armed.id, { triggerAlert: null }, "owner-1");
    expect(updated.triggerAlert).toBeNull();
    await expect(service.update(armed.id, { triggerAlert: "flow.failed" }, "owner-1")).rejects.toThrow(/choose a condition/);
    expect(Object.keys(alertTriggers)).not.toContain("flow.failed");
  });

  it("runs a fired flow as its creator, and records a creator who can no longer run it", async () => {
    const store = flowStore();
    const jobs = quickJobs(store);
    const service = createFlowService({ store, jobs, pollMs: 2 });
    const flow = await service.create({ name: "Tidy when full", steps: tidy, createdBy: "owner-1", triggerAlert: "storage.root.full" });
    expect(service.fireForAlert(flow.id, "the root disk is nearly full")).toBe("started");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(jobs.calls).toEqual([{ operationId: "docker.prune", actorId: "owner-1", role: "owner" }]);
    expect(store.audits.some((entry) => entry.event === "flow.alert-fired")).toBe(true);

    const demoted = await service.create({ name: "Viewer's", steps: tidy, createdBy: "viewer-1", triggerAlert: "storage.root.full" });
    service.fireForAlert(demoted.id, "the root disk is nearly full");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.getFlow(demoted.id).lastResult).toMatch(/^skipped: viewer-1 can no longer approve jobs/);
    expect(service.fireForAlert("missing", "x")).toBe("not-found");
    expect(service.fireForAlert(store.createFlow({ name: "plain", steps: tidy, createdBy: "owner-1" }).id, "x")).toBe("not-found");
  });
});

describe("a dry run", () => {
  it("says what each step would do and stages nothing", async () => {
    const store = flowStore();
    const jobs = quickJobs(store);
    const service = createFlowService({ store, jobs, pollMs: 2 });
    const report = await service.dryRun({ name: "Night", steps: [
      { operationId: "controller.backup.create", parameters: {}, name: "backup" },
      { operationId: "docker.prune", parameters: {}, when: { value: "{{ steps.backup.ok }}", equals: true }, onFailure: "continue", retry: 2 },
    ] }, { role: "owner" });
    expect(report).toMatchObject({ name: "Night", wouldRun: true, refusals: [] });
    expect(report.steps[1]).toMatchObject({ step: 2, operationId: "docker.prune", risk: "medium", reads: ["backup"], condition: { value: "{{ steps.backup.ok }}", equals: true }, onFailure: "continue", retry: 2, problem: null });
    expect(jobs.calls).toEqual([]);
    expect(store.audits).toEqual([]);
  });

  it("names every step that would stop the run, not only the first", async () => {
    const store = flowStore();
    const service = createFlowService({ store, jobs: quickJobs(store), pollMs: 2 });
    const report = await service.dryRun({ steps: [
      { operationId: "not.real", parameters: {} },
      { operationId: "app.inspect", parameters: {} },
      { operationId: "storage.format", parameters: {} },
      { operationId: "docker.prune", parameters: { extra: true } },
      { operationId: "docker.prune", parameters: {}, when: { value: "{{ steps.nowhere.ok }}" } },
    ] }, { role: "owner" });
    expect(report.wouldRun).toBe(false);
    expect(report.steps.map((step) => step.problem)).toEqual([
      "it is not a registered operation",
      "it only reads, and a flow's steps are changes",
      "it is high risk, and a flow cannot hold a high-risk step",
      expect.stringMatching(/accepts no parameters/),
      "it reads steps.nowhere, which is not an earlier step's name",
    ]);
    expect(report.steps[0]).toMatchObject({ operationId: null, title: "An operation this server does not have" });
  });

  it("refuses for the run what the run would refuse, and answers junk without throwing", async () => {
    const store = flowStore();
    const service = createFlowService({ store, jobs: quickJobs(store), pollMs: 2 });
    expect((await service.dryRun({ steps: tidy }, { role: "viewer" })).refusals).toContain("Viewers cannot run flows");
    store.getSetting = () => "always-password";
    expect((await service.dryRun({ steps: tidy }, { role: "owner" })).refusals.join()).toMatch(/always ask/);
    store.getSetting = () => null;
    for (const steps of [undefined, "x", [], Array.from({ length: 11 }, () => tidy[0])]) {
      expect(await service.dryRun({ steps }, { role: "owner" })).toMatchObject({ wouldRun: false, steps: [] });
    }
    expect((await service.dryRun({ steps: [null, { operationId: {} }] }, { role: "owner" })).steps.map((step) => step.problem)).toEqual(["it is not a registered operation", "it is not a registered operation"]);
    await expect(service.dryRun({ id: "missing" }, { role: "owner" })).rejects.toThrow("Flow not found");
  });

  it("keeps a step only the owner may run to the owner, and a step high with these settings out", async () => {
    const store = flowStore();
    const jobs = { ...quickJobs(store), effectiveRisk: async () => "high" };
    const service = createFlowService({ store, jobs, pollMs: 2 });
    const secretUrl = "https://ntfy.example/owner-marker-topic";
    const steps = [{ operationId: "http.request", parameters: { url: secretUrl, method: "POST", body: 7 } }];
    const operator = await service.dryRun({ steps }, { role: "operator" });
    expect(operator.steps[0].problem).toBe("only the owner may run it");
    expect(JSON.stringify(operator)).not.toContain("owner-marker-topic");
    const owner = await service.dryRun({ steps: tidy }, { role: "owner" });
    expect(owner.steps[0]).toMatchObject({ risk: "high", problem: expect.stringMatching(/high risk with these settings/) });
  });
});
