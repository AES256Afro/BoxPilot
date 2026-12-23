import { describe, expect, it, vi } from "vitest";
import { auditHistoryKey, auditLatestKey, auditPreviousKey, auditSettingKey, createAuditService, findingsForAgents, normalizeAuditSettings } from "./audit.mjs";
import { describeAudit } from "./agents/tool-text.mjs";
import { runAudit } from "../packages/audit/src/index.mjs";
import { sampleCloudflare, sampleFetch, sampleGithub } from "../packages/audit/src/sample.mjs";

const now = new Date("2026-12-20T12:00:00Z");

function settingsStore() {
  const values = new Map();
  return { values, getSetting: (key, fallback = null) => (values.has(key) ? structuredClone(values.get(key)) : fallback), setSetting: (key, value) => { values.set(key, structuredClone(value)); } };
}

async function sampleRun(options = {}) {
  return runAudit({ cloudflareToken: "cf-sample-token-0123456789abcdef", fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now, ...options }) }), now: () => now });
}

function helperWith(runs, tokens = { cloudflare: { saved: true }, github: { saved: false } }) {
  const queue = [...runs];
  return { request: vi.fn(async (operation) => (operation === "audit.tokens.inspect" ? { tokens } : queue.shift())) };
}

describe("audit settings", () => {
  it("keep only known cadences and real repository names", () => {
    expect(normalizeAuditSettings({ everyHours: 3, githubRepos: ["a/b", "../x", "a/b", 5] })).toEqual({ enabled: true, everyHours: 24, githubRepos: ["a/b"] });
    expect(normalizeAuditSettings({ enabled: false, everyHours: 6 })).toMatchObject({ enabled: false, everyHours: 6 });
  });
});

describe("the audit service", () => {
  it("runs when due, keeps the run, and says what is new and what was fixed", async () => {
    const store = settingsStore();
    const first = await sampleRun();
    const second = await sampleRun({ selfCanWrite: true });
    const helper = helperWith([first, second]);
    const alerts = { tell: vi.fn(async () => ({ notified: true })) };
    let clock = now.getTime();
    const service = createAuditService({ store, helper, alerts, now: () => new Date(clock) });
    await service.tick();
    expect(store.values.get(auditLatestKey).startedAt).toBe(first.startedAt);
    expect(alerts.tell).not.toHaveBeenCalled();
    await service.tick();
    expect(helper.request.mock.calls.filter(([operation]) => operation === "audit.collect")).toHaveLength(1);
    clock += 25 * 3600_000;
    await service.tick();
    expect(store.values.get(auditPreviousKey)).toBeDefined();
    expect(alerts.tell).toHaveBeenCalledTimes(1);
    expect(alerts.tell.mock.calls[0][0]).toMatchObject({ key: "audit.findings", priority: "high" });
    expect(alerts.tell.mock.calls[0][0].message).toMatch(/critical: Audit token, The audit token can change the account/);
    const status = await service.status();
    expect(status.changes.appeared.length).toBe(1);
    expect(status.latest.inventory.cloudflare.zones).toHaveLength(4);
    expect(status.history).toHaveLength(2);
    expect(service.report()).toContain("## Since the last run");
  });

  it("does not run without a saved token, or when turned off", async () => {
    const store = settingsStore();
    const helper = helperWith([], { cloudflare: { saved: false }, github: { saved: false } });
    const service = createAuditService({ store, helper, now: () => now });
    await service.tick();
    expect(helper.request.mock.calls.some(([operation]) => operation === "audit.collect")).toBe(false);
    store.values.set(auditSettingKey, { enabled: false });
    const off = helperWith([]);
    await createAuditService({ store, helper: off, now: () => now }).tick();
    expect(off.request).not.toHaveBeenCalled();
  });

  it("keeps the last good run when a run reads nothing, and records the attempt", async () => {
    const store = settingsStore();
    const good = await sampleRun();
    let clock = now.getTime();
    const helper = { request: vi.fn(async (operation) => { if (operation === "audit.tokens.inspect") return { tokens: { cloudflare: { saved: true } } }; if (helper.request.mock.calls.filter(([id]) => id === "audit.collect").length === 1) return good; throw new Error("helper went away"); }) };
    const service = createAuditService({ store, helper, now: () => new Date(clock) });
    await service.tick();
    clock += 25 * 3600_000;
    await service.tick();
    const latest = store.values.get(auditLatestKey);
    expect(latest.startedAt).toBe(good.startedAt);
    expect(latest.lastAttempt.error).toMatch(/helper went away/);
    expect(store.values.get(auditHistoryKey)).toHaveLength(2);
  });

  it("tries again after an hour, two, four, not every ten minutes, and tells the owner once that it cannot read", async () => {
    const store = settingsStore();
    const good = await sampleRun();
    let clock = now.getTime();
    let runs = 0;
    const helper = { request: async (operation) => { if (operation === "audit.tokens.inspect") return { tokens: { cloudflare: { saved: true } } }; runs += 1; if (runs === 1) return good; return { ...good, startedAt: new Date(clock).toISOString(), sources: { cloudflare: { ok: false, message: "Cloudflare did not accept this token" } }, results: [] }; } };
    const alerts = { tell: vi.fn(async () => ({})) };
    const service = createAuditService({ store, helper, alerts, now: () => new Date(clock) });
    for (let minutes = 0; minutes <= 48 * 60; minutes += 10) { await service.tick(); clock += 10 * 60_000; }
    // The good run, then from hour 24: +1, +2, +4, +8.
    expect(runs).toBe(6);
    expect(alerts.tell).toHaveBeenCalledTimes(1);
    expect(alerts.tell.mock.calls[0][0]).toMatchObject({ key: "audit.findings", title: "The audit can no longer read Cloudflare", message: expect.stringMatching(/did not accept this token/) });
  });

  it("does not announce old findings as new after a run that could not read one source", async () => {
    const store = settingsStore();
    const both = await runAudit({ cloudflareToken: "cf-sample-token-0123456789abcdef", githubToken: "github_pat_sample_0123456789abcdef", fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now }), github: sampleGithub({ now }) }), now: () => now });
    const blind = { ...both, sources: { ...both.sources, github: { ok: false, message: "timed out" } }, results: both.results.filter((entry) => entry.source !== "github") };
    let clock = now.getTime();
    const alerts = { tell: vi.fn(async () => ({})) };
    const service = createAuditService({ store, helper: helperWith([both, blind, blind, blind, both]), alerts, now: () => new Date(clock) });
    for (let run = 0; run < 5; run += 1) { await service.run(); clock += 25 * 3600_000; }
    expect(alerts.tell.mock.calls.map(([notice]) => notice.title)).toEqual(["The audit can no longer read GitHub"]);
    expect((await service.status()).changes.appeared).toEqual([]);
  });

  it("tells of a problem that was fixed and came back, though its check has a row only while it is wrong", async () => {
    const store = settingsStore();
    const good = await sampleRun();
    const exposed = good.results.find((entry) => entry.status === "fail" && entry.subject.parent && !good.results.some((other) => other.check === entry.check && other.status === "pass"));
    expect(exposed).toBeDefined();
    const fixed = { ...good, results: good.results.filter((entry) => entry.key !== exposed.key) };
    let clock = now.getTime();
    const alerts = { tell: vi.fn(async () => ({})) };
    const service = createAuditService({ store, helper: helperWith([good, fixed, fixed, good]), alerts, now: () => new Date(clock) });
    await service.run();
    clock += 25 * 3600_000;
    await service.run();
    expect((await service.status()).changes.fixed.map((entry) => entry.key)).toEqual([exposed.key]);
    expect(store.values.get(auditLatestKey).carried).toEqual([]);
    for (let run = 0; run < 2; run += 1) { clock += 25 * 3600_000; await service.run(); }
    expect((await service.status()).changes.appeared).toEqual([exposed.key]);
  });

  it("tries a source that failed again within the week, and keeps the page's comparison with the week before", async () => {
    const store = settingsStore();
    store.values.set(auditSettingKey, { enabled: true, everyHours: 168 });
    const both = await runAudit({ cloudflareToken: "cf-sample-token-0123456789abcdef", githubToken: "github_pat_sample_0123456789abcdef", fetcher: sampleFetch({ cloudflare: sampleCloudflare({ now }), github: sampleGithub({ now }) }), now: () => now });
    let clock = now.getTime();
    const collected = [];
    const helper = { request: async (operation) => {
      if (operation === "audit.tokens.inspect") return { tokens: { cloudflare: { saved: true }, github: { saved: true } } };
      collected.push((clock - now.getTime()) / 3600_000);
      const at = new Date(clock).toISOString();
      const blind = collected.length > 1 && collected.length < 4;
      return { ...both, startedAt: at, finishedAt: at, ...(blind ? { sources: { ...both.sources, github: { ok: false, message: "timed out" } }, results: both.results.filter((entry) => entry.source !== "github") } : {}) };
    } };
    const service = createAuditService({ store, helper, now: () => new Date(clock) });
    for (; clock <= now.getTime() + 180 * 3600_000; clock += 3600_000) await service.tick();
    // The first week, the run that lost GitHub, and its tries one and two hours on; then the next week.
    expect(collected).toEqual([0, 168, 169, 171]);
    expect(store.values.get(auditPreviousKey).startedAt).toBe(now.toISOString());
    expect((await service.status()).changes).toMatchObject({ appeared: [], fixed: [] });
  });

  it("refuses a second run from the page while one runs or just ended", async () => {
    const store = settingsStore();
    const service = createAuditService({ store, helper: helperWith([await sampleRun()]), now: () => now });
    expect(service.runNow("owner")).toMatchObject({ started: true });
    expect(service.runNow("owner")).toMatchObject({ started: false, running: true });
    await service.run();
    expect(service.runNow("owner")).toMatchObject({ started: false, running: false });
  });
});

describe("what the agents read", () => {
  it("is the open findings, worst first, with their fixes", async () => {
    const view = findingsForAgents(await sampleRun(), { limit: 3 });
    expect(view.findings).toHaveLength(3);
    expect(view.findings[0].severity).toBe("high");
    expect(view.findings[0].fix?.summary).toBeTruthy();
    expect(view.more).toBeGreaterThan(0);
  });

  it("is no all clear when a service did not answer or a check was not made", async () => {
    const run = await sampleRun();
    const clean = { ...run, results: run.results.filter((entry) => entry.status === "pass") };
    expect(describeAudit(findingsForAgents(clean))).toMatch(/found nothing open\.$/);
    const blind = { ...clean, sources: { ...clean.sources, github: { ok: false, message: "GitHub answered HTTP 503." } }, results: [...clean.results, { ...clean.results[0], key: "other", status: "unavailable" }] };
    expect(describeAudit(findingsForAgents(blind))).toMatch(/nothing open in what it read\. This is not an all clear: GitHub was not read: GitHub answered HTTP 503\. 1 check could not be made/);
  });
});
