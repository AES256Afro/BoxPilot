/**
 * Templates that hold (M110): every shipped template passes its own Builder warnings, and the
 * warnings catch a spec whose parts disagree; a finding stands in for a read for a day at most and
 * never for a question about the last hour; the server's own day is the one counted; a supervisor
 * lists the specialists that share findings first and not the agents that answer people; the
 * planner's example carries no confidence to copy; a watcher's schedule waits while its app is
 * missing; seeds follow their template; and agents already made get the templates' changes where
 * they still carry BoxPilot's old words.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { createAppNeeds } from "./app-needs.mjs";
import { localDayOf } from "./budget.mjs";
import { wantsFresh } from "./findings.mjs";
import { plannerSystem, readUnderstanding } from "./intent.mjs";
import { createAgentMigrations } from "./migrations.mjs";
import { specialistsFor } from "./orchestrator.mjs";
import { rulesFor } from "./prompt.mjs";
import { normalizeSpec, scopeWarnings } from "./spec.mjs";
import { agentTemplates, templateById, templateExamples } from "./templates.mjs";

const hour = 3_600_000;
let h;
afterEach(async () => { await h?.close(); h = null; });

describe("the Builder's warnings", () => {
  it("say nothing about any template as it ships (audit function 2.1)", () => {
    for (const template of agentTemplates) expect(scopeWarnings(template.spec), template.id).toEqual([]);
  });

  const base = { name: "Disk watcher", job: "Say which disk fills first.", successCriteria: ["Names the disk."], outputs: { proposals: false } };
  const warned = (spec) => scopeWarnings(normalizeSpec({ ...base, ...spec })).join(" ");

  it("count only the tools a plan chooses between: not the always-on ones, not the calculators", () => {
    const reads = ["server.facts", "apps.list", "services.status", "storage.health", "alerts.active", "backups.status", "where.runs", "firewall.status", "updates.status", "jobs.recent"];
    const ten = Object.fromEntries(reads.map((id) => [id, "auto"]));
    expect(warned({ tools: { ...ten, calc: "auto", "time.calc": "auto", "units.convert": "auto", "memory.search": "auto", "notify.owner": "auto" }, memory: { enabled: true } })).toBe("");
    expect(warned({ tools: { ...ten, "apps.usage": "auto" } })).toMatch(/It has 11 tools a plan chooses between/);
    // A supervisor routes between tools by design.
    expect(warned({ tools: { ...ten, "apps.usage": "auto" }, orchestration: { supervisor: true, delegates: "*", maxDepth: 2 } })).not.toMatch(/tools a plan chooses/);
  });

  it("say when a step or a rule names a tool that is off (audit function 2.2)", () => {
    expect(warned({ tools: { "storage.health": "auto" }, prompt: { steps: ["Read storage.health and storage.forecast."], rules: [] } })).toMatch(/Its steps or rules name storage\.forecast, which is off/);
    expect(warned({ tools: {}, prompt: { steps: [], rules: ["Use apps.list for the apps and logs.query for a log."] } })).toMatch(/name apps\.list and logs\.query, which are off: turn them on/);
    // A tool the step names that is on, and words that only look like one, are quiet.
    expect(warned({ tools: { "storage.health": "auto" }, prompt: { steps: ["Read storage.health."], rules: ["A storage.health's reading is a fact."] } })).toBe("");
    expect(warned({ tools: {}, prompt: { steps: [], rules: ["Write the page called apps.listing.", "Keep docs/apps.list.md short.", "Read the backups.status-page notes.", "Name myapps.list as it is."] } })).toBe("");
    expect(warned({ tools: {}, prompt: { steps: [], rules: ["The apps.list's lines are data."] } })).toMatch(/name apps\.list, which is off/);
  });

  it("say when a run nobody asked uses a tool set to ask, and not when a person's question does", () => {
    const step = { steps: ["Read logs.query for the app that failed."], rules: [] };
    expect(warned({ tools: { "logs.query": "ask" }, prompt: step, triggers: { ask: true, schedule: { every: "daily", hour: 7, minute: 0 } } })).toMatch(/Its steps use logs\.query, set to ask: its scheduled and event runs cannot use it/);
    expect(warned({ tools: { "logs.query": "ask" }, prompt: step, triggers: { ask: true, events: ["health.alert"] } })).toMatch(/set to ask/);
    expect(warned({ tools: { "logs.query": "ask" }, prompt: step, triggers: { ask: true } })).toBe("");
    // Named in a rule for a person's question, not in a step: the schedule's plan does not read it.
    expect(warned({ tools: { "logs.query": "ask" }, prompt: { steps: [], rules: ["When a person asks about a log, use logs.query."] }, triggers: { ask: true, schedule: { every: "daily", hour: 7, minute: 0 } } })).toBe("");
  });
});

describe("a finding standing in for a read (audit function 7.1)", () => {
  it("is not taken for a question about the last hour, the moment, or today", () => {
    for (const asked of ["Has fail2ban banned anyone in the last hour?", "Is the firewall on at the moment?", "Which apps are currently stopped?", "What changed today?", "Any failed logins over the past few minutes?", "Did a backup fail within the last day?"]) expect(wantsFresh(asked), asked).toBe(true);
    for (const asked of ["Has fail2ban banned anyone lately?", "Is the firewall on?", "What did last week's survey find?", "When was the current backup taken?"]) expect(wantsFresh(asked), asked).toBe(false);
  });

  it("is offered for a day at most, whatever its finder's cadence", async () => {
    h = await createAgentsHarness();
    h.enable();
    const keeper = h.service.createAgent(h.caller("owner"), { template: "server-keeper" });
    const reviewer = h.service.createAgent(h.caller("owner"), { template: "security-reviewer" });
    // Monday's weekly review, fresh until next Monday by its cadence.
    h.store.writeFinding(reviewer.id, { kind: "routine", title: "What to tighten", body: "fail2ban banned 14 addresses.", readRole: "owner", freshUntil: new Date(h.now().getTime() + 7 * 24 * hour).toISOString(), source: { agentId: reviewer.id, agentName: "Security Reviewer", kind: "routine" } });
    const offered = async () => {
      h.service.startRun(h.caller("owner"), keeper.id, { kind: "ask", question: "Has fail2ban banned anyone lately?" });
      const claim = await h.service.runnerNext(h.runnerId, { waitMs: 0 });
      await h.runner.execute(claim);
      return claim.findings.map((finding) => finding.title);
    };
    h.advance(23 * hour);
    expect(await offered()).toEqual(["Security Reviewer's finding"]);
    h.advance(2 * hour);
    expect(await offered()).toEqual([]);
  });
});

describe("the server's own day (audit bugs 3.2)", () => {
  it("counts people's thumbs on the day they gave them where the server is", () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      // 21:30 in New York on the 3rd is the 4th in UTC.
      expect(localDayOf("2026-12-04T02:30:00Z")).toBe("2026-12-03");
      process.env.TZ = "Asia/Tokyo";
      expect(localDayOf("2026-12-04T18:10:00Z")).toBe("2026-12-05");
    } finally {
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });

  it("puts a thumb given in the evening on that evening's day on the Evaluation tab", async () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      // 21:30 on 3 December in New York: 02:30 on the 4th in UTC.
      h = await createAgentsHarness({ start: new Date("2026-12-04T02:30:00Z") });
      h.enable();
      const guide = h.service.createAgent(h.caller("owner"), { template: "house-guide" });
      h.service.startRun(h.caller("owner"), guide.id, { kind: "ask", question: "What is this server called?" });
      const run = await h.runNext();
      h.service.giveFeedback(h.caller("owner"), run.id, { verdict: "up" });
      expect(h.service.getEvaluation(h.caller("owner"), guide.id).people).toEqual([{ day: "2026-12-03", up: 1, down: 0 }]);
    } finally {
      if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    }
  });

  it("tells an agent the calculators it has, and no other", () => {
    expect(rulesFor(templateById("resource-watch").spec)).toContain("- Work out every number - sums, shares, differences, dates, sizes - with calc, never in your head.");
    expect(rulesFor(templateById("pihole-watcher").spec)).toContain("with calc, time.calc or units.convert, never in your head.");
    expect(rulesFor(templateById("server-keeper").spec)).not.toMatch(/time\.calc|units\.convert/);
    expect(rulesFor(templateById("environment-scout").spec)).toContain("- Use the numbers your tools give, as they give them. Do not work out new ones.");
  });
});

describe("a supervisor's specialists (audit function 10.3)", () => {
  const agent = (id, { viewer = false, shares = true, paused = false } = {}) => ({ id, name: id, paused, spec: { job: `${id}'s job`, audience: viewer ? ["owner", "operator", "viewer"] : ["owner", "operator"], sharing: { shareFindings: shares, useFindings: true } } });
  const keeper = { orchestration: { supervisor: true, delegates: "*", maxDepth: 2 } };

  it("lists those that share findings first and leaves out the agents a viewer asks, eight at most", () => {
    const agents = [agent("tech-support", { viewer: true, shares: false }), agent("house-guide", { viewer: true, shares: false }), agent("doc-writer", { shares: false }), ...Array.from({ length: 8 }, (_, index) => agent(`watcher-${index + 1}`)), agent("self"), agent("resting", { paused: true })];
    const listed = specialistsFor(keeper, agents, "self").map((entry) => entry.id);
    expect(listed).toEqual(["watcher-1", "watcher-2", "watcher-3", "watcher-4", "watcher-5", "watcher-6", "watcher-7", "watcher-8"]);
    expect(specialistsFor(keeper, agents.slice(0, 4), "self").map((entry) => entry.id)).toEqual(["watcher-1", "doc-writer"]);
  });

  it("keeps an agent the owner named, whoever may ask it", () => {
    const named = { orchestration: { supervisor: true, delegates: ["tech-support", "watcher-1"], maxDepth: 2 } };
    expect(specialistsFor(named, [agent("tech-support", { viewer: true, shares: false }), agent("watcher-1"), agent("watcher-2")], "self").map((entry) => entry.id)).toEqual(["watcher-1", "tech-support"]);
    expect(specialistsFor({ orchestration: { supervisor: false } }, [agent("watcher-1")], "self")).toEqual([]);
  });
});

describe("the planner's example (audit function 10.4)", () => {
  it("carries no confidence to copy, and says what confidence means", () => {
    const system = plannerSystem({ name: "Steve", job: "Know this server." }, [{ fn: "storage_health", title: "Drives" }]);
    const example = system.split("\n").find((line) => line.startsWith("{"));
    expect(JSON.parse(example)).not.toHaveProperty("confidence");
    expect(system).toContain("confidence: how sure you are that you understood the request, from 0 (a guess) to 1 (certain)");
  });

  it("reads a confidence left out or null as none, not as 0", () => {
    const of = (raw) => { const result = readUnderstanding(raw); return (result.understanding ?? result).confidence; };
    expect(of({ goal: "Say how full the disk is", plan: [] })).toBeNull();
    expect(of({ goal: "Say how full the disk is", confidence: null, plan: [] })).toBeNull();
    expect(of({ goal: "Say how full the disk is", confidence: "0.7", plan: [] })).toBe(0.7);
    expect(of({ goal: "Say how full the disk is", confidence: 0.3, plan: [] })).toBe(0.3);
  });
});

describe("a watcher whose app is not on this server (audit function 2.3)", () => {
  it("knows the app is there, missing, or could not be told, and reads again after fifteen minutes", async () => {
    let at = Date.parse("2026-12-03T12:00:00Z");
    const answers = [{ places: [], unread: false }, { places: [{ kind: "host" }], unread: false }];
    const calls = [];
    const audited = [];
    const needs = createAppNeeds({ whereRuns: async (name) => { calls.push(name); return answers.shift() ?? { places: [], unread: true }; }, now: () => new Date(at), audit: (type, entry) => audited.push([type, entry.details.app]) });
    expect(await needs.present("pihole")).toBe(false);
    at += 14 * 60_000;
    expect(await needs.present("pihole")).toBe(false);
    expect(calls).toEqual(["pihole"]);
    at += 2 * 60_000;
    expect(await needs.present("pihole")).toBe(true);
    at += 16 * 60_000;
    // A reading that missed a source and found nothing is not "missing".
    expect(await needs.present("pihole")).toBeNull();
    const broken = createAppNeeds({ whereRuns: async () => { throw new Error("helper restarting"); }, now: () => new Date(at), audit: () => {} });
    expect(await broken.present("theyspy")).toBeNull();
    expect(audited).toEqual([]);
  });

  it("waits only for an agent of that template that still reads the app, and says so once a day", async () => {
    let at = Date.parse("2026-12-03T12:00:00Z");
    const audited = [];
    const needs = createAppNeeds({ whereRuns: async () => ({ places: [], unread: false }), now: () => new Date(at), audit: (type, entry) => audited.push(`${type} ${entry.subjectId} ${entry.details.app}`) });
    const watcher = { id: "w1", template: "pihole-watcher", spec: templateById("pihole-watcher").spec };
    expect(await needs.scheduleWaits(watcher)).toMatchObject({ app: "pihole", title: "Pi-hole" });
    at += 6 * hour;
    expect(await needs.scheduleWaits(watcher)).toMatchObject({ app: "pihole" });
    expect(audited).toEqual(["agents.schedule.waiting w1 pihole"]);
    at += 24 * hour;
    await needs.scheduleWaits(watcher);
    expect(audited).toHaveLength(2);
    // Its maker turned the Pi-hole read off: it is their agent now, and runs.
    expect(await needs.scheduleWaits({ ...watcher, spec: { ...watcher.spec, tools: { ...watcher.spec.tools, "pihole.stats": "off" } } })).toBeNull();
    expect(await needs.scheduleWaits({ id: "k1", template: "server-keeper", spec: templateById("server-keeper").spec })).toBeNull();
    expect(await needs.scheduleWaits({ id: "c1", template: null, spec: templateById("pihole-watcher").spec })).toBeNull();
  });

  it("moves on to its next time without a run, while a person may still ask it", async () => {
    h = await createAgentsHarness({ start: new Date("2026-12-03T12:00:00Z") });
    h.enable();
    // TheySpy is on no stub of this server; Pi-hole is a BoxPilot app.
    const spyware = h.service.createAgent(h.caller("owner"), { template: "spyware-watch" });
    const pihole = h.service.createAgent(h.caller("owner"), { template: "pihole-watcher" });
    for (const agent of [spyware, pihole]) h.store.setNextRun(agent.id, new Date(h.now().getTime() - 60_000).toISOString());
    await h.service.tick();
    const queued = h.store.activeRuns().filter((run) => run.kind === "schedule").map((run) => run.agentId);
    expect(queued).toEqual([pihole.id]);
    expect(Date.parse(h.store.getAgent(spyware.id).nextRunAt)).toBeGreaterThan(h.now().getTime());
    expect(h.service.startRun(h.caller("owner"), spyware.id, { kind: "ask", question: "Did any device look up a spyware address?" }).run ?? h.store.activeRuns().find((run) => run.agentId === spyware.id)).toBeTruthy();
    const catalog = await h.service.catalog();
    expect(catalog.templates.find((template) => template.id === "spyware-watch").needs).toEqual({ app: "theyspy", title: "TheySpy", present: false });
    expect(catalog.templates.find((template) => template.id === "pihole-watcher").needs).toEqual({ app: "pihole", title: "Pi-hole", present: true });
    expect(catalog.templates.find((template) => template.id === "server-keeper").needs).toBeNull();
  });
});

describe("a template's seeds (audit function 9.1)", () => {
  it("follow the template at each start: reworded or moved seeds are written again, dropped ones go, deleted ones stay gone", async () => {
    h = await createAgentsHarness();
    const helper = h.service.createAgent(h.caller("owner"), { template: "it-support" });
    // A server that has started before: its one-time migrations, which seed, already ran.
    h.service.start()();
    const seeds = () => Object.fromEntries(h.store.listExamples(helper.id).filter((example) => example.source.startsWith("seed:")).map((example) => [example.source, `${example.request} -> ${example.plan.map((entry) => entry.tool).join(" ")}`]));
    const shipped = templateExamples["it-support"];
    expect(Object.keys(seeds())).toHaveLength(shipped.length);
    // As an older BoxPilot left them: one in other words, one on another tool, one the template no longer ships.
    const book = h.store.listExamples(helper.id);
    const byId = (id) => book.find((example) => example.source === `seed:${id}`);
    h.store.deleteExample(helper.id, byId("hostname").id);
    h.store.addExample({ agentId: helper.id, source: "seed:hostname", signal: "seed", request: "What's the box called?", plan: [{ step: "Read", tool: "server.facts" }], readRole: "viewer" });
    h.store.deleteExample(helper.id, byId("running").id);
    h.store.addExample({ agentId: helper.id, source: "seed:running", signal: "seed", request: "Is Jellyfin running?", plan: [{ step: "Read", tool: "repair.findings" }], readRole: "viewer" });
    h.store.addExample({ agentId: helper.id, source: "seed:where-pihole", signal: "seed", request: "Where does Pi-hole run on this server?", plan: [{ step: "Read", tool: "where.runs" }], readRole: "viewer" });
    // The owner deleted one, and kept one of their own.
    h.store.deleteExample(helper.id, byId("slow").id);
    h.store.addExample({ agentId: helper.id, source: "run-1", signal: "thumbs-up", request: "Why is Jellyfin slow?", plan: [{ step: "Read", tool: "apps.usage" }] });
    const stop = h.service.start();
    stop();
    const after = seeds();
    expect(after["seed:hostname"]).toBe("What is this server called? -> server.facts");
    expect(after["seed:running"]).toBe("Is Jellyfin running? -> apps.list");
    expect(after).not.toHaveProperty("seed:where-pihole");
    expect(after).not.toHaveProperty("seed:slow");
    expect(Object.keys(after)).toHaveLength(shipped.length - 1);
    expect(h.store.listExamples(helper.id).find((example) => example.source === "run-1")).toBeTruthy();
  });
});

describe("agents already made from a template (templatesHold)", () => {
  const before = (id) => {
    // The template as M109 shipped it: what an agent made before M110 carries.
    const spec = structuredClone(templateById(id).spec);
    return spec;
  };

  function world(agents, notes = []) {
    const versions = [];
    const renamed = [];
    const failures = [];
    const migrations = createAgentMigrations({
      store: {
        listAgents: () => agents, getAgent: () => null,
        // As the store does: the next migration reads the version the last one saved.
        addVersion: (agentId, { spec, note }) => { versions.push({ agentId, spec, note }); const agent = agents.find((entry) => entry.id === agentId); if (agent) agent.spec = spec; return 2; },
        listNotes: (agentId) => notes.filter((note) => note.agentId === agentId),
        updateNote: (agentId, noteId, { title }) => { renamed.push(`${agentId} ${noteId} ${title}`); return { id: noteId, title }; },
      },
      state: { getSetting: () => ({ runSeconds: {}, sharing: {}, eyes: {}, surveyWide: {}, eyesMore: {}, headroom: {}, wording: {}, techSupport: {}, examples: {} }), setSetting: () => {} },
      now: () => new Date("2026-12-03T12:00:00Z"), audit: () => {}, nextRunFor: () => null, sharingFor: (agent) => agent.spec.sharing ?? { shareFindings: true, useFindings: true },
      seedAgentExamples: () => 0, logFailure: (key, error) => failures.push(`${key}: ${error}`),
    });
    return { ...migrations, versions, renamed, failures };
  }

  it("gives each its template's new words where it still carries BoxPilot's old ones, and keeps its maker's", () => {
    const keeper = before("server-keeper");
    keeper.prompt.rules = ["Look before you answer: use the tools, never guess.", "Use calc, time.calc and units.convert for any number you work out.", "Suggest a plan only when a registered operation clearly fixes something you found."];
    keeper.prompt.steps = keeper.prompt.steps.map((step) => (step.startsWith("Hand a question") ? "Hand a question about Pi-hole or about backups to that specialist with agents.handoff, and answer the rest yourself." : step));
    keeper.tools = { ...keeper.tools, "time.calc": "auto", "units.convert": "auto" };
    const reviewer = before("security-reviewer");
    reviewer.job = "Review how this server is exposed (the firewall, fail2ban, SSH and accounts, the tunnel, the apps that listen) and rank what to tighten, most important first, with evidence and a next step.";
    reviewer.prompt.rules = [...reviewer.prompt.rules, "Use the numbers and names the tools give, as they give them. Do not work out new ones."];
    const support = before("it-support");
    for (const id of ["where.runs", "updates.status", "repair.findings", "protection.status", "document.read", "firewall.status"]) support.tools[id] = "auto";
    // As it was before help.where (M68): the next migration gives it the tool's rule.
    support.tools["help.where"] = "off";
    support.prompt.rules = support.prompt.rules.map((rule) => (rule.includes("help.where") ? "Answer a how-to question from docs.search, and name the page it gives." : rule));
    const watch = before("resource-watch");
    watch.prompt.rules = watch.prompt.rules.map((rule) => (rule.startsWith("Keep one note titled") ? "Keep one note titled \"Readings\": the machine's load, memory and swap and each app's share, with today's date. Your notes come with the request; compare with them, then write it again." : rule));
    watch.prompt.steps = watch.prompt.steps.map((step) => (step.startsWith("Compare with your") ? "Compare with your Readings note, work out what changed with calc, and write today's readings with notes.write." : step));
    const writer = before("doc-writer");
    writer.prompt.rules = writer.prompt.rules.map((rule) => rule.replace("from Today here:", "from Now:"));
    const scout = before("environment-scout");
    scout.prompt.rules = [
      ...scout.prompt.rules.filter((rule) => !rule.startsWith("A drive storage.health says") && !rule.startsWith("Name the apps that hold data")),
      "A drive storage.health says was spun down to save power is normal and not a problem: BoxPilot leaves an idle disk asleep rather than wake it to read its health. List it under Fine, with its last reading.",
      "Use the numbers and dates the tools give, as they give them. Do not work out new ones.",
      "backups.status lists BoxPilot's own database backups, the copies off this server and which apps' backups were test-restored, not every app's backups. Name the apps that hold data with no test restore; for which have a backup at all, point to the Backups page.",
    ];
    // A Security Reviewer whose maker wrote its job: theirs.
    const own = before("security-reviewer");
    own.job = "Tell me what the internet can reach.";
    const pihole = before("pihole-watcher");
    pihole.budget = { ...pihole.budget, runSeconds: 300 };
    const agents = [["keeper", "server-keeper", keeper], ["reviewer", "security-reviewer", reviewer], ["support", "it-support", support], ["watch", "resource-watch", watch], ["writer", "doc-writer", writer], ["scout", "environment-scout", scout], ["own", "security-reviewer", own], ["pihole", "pihole-watcher", pihole]]
      .map(([id, template, spec]) => ({ id, template, spec: normalizeSpec(spec), nextRunAt: null }));
    const w = world(agents, [{ agentId: "watch", id: "n1", title: "Readings" }, { agentId: "watch", id: "n2", title: "Swap last week" }]);
    w.migrateDefaults();
    expect(w.failures).toEqual([]);
    const saved = Object.fromEntries(w.versions.map((version) => [version.agentId, version.spec]));
    expect(Object.keys(saved).sort()).toEqual(["keeper", "pihole", "reviewer", "scout", "support", "watch", "writer"]);
    expect(saved.pihole.budget.runSeconds).toBe(480);
    for (const [id, template] of [["keeper", "server-keeper"], ["reviewer", "security-reviewer"], ["watch", "resource-watch"], ["writer", "doc-writer"], ["scout", "environment-scout"]]) {
      expect(saved[id].prompt.rules.slice().sort(), id).toEqual(templateById(template).spec.prompt.rules.slice().sort());
      expect(saved[id].prompt.steps, id).toEqual(templateById(template).spec.prompt.steps);
    }
    expect(saved.keeper.tools).toMatchObject({ calc: "auto", "time.calc": "off", "units.convert": "off" });
    expect(saved.reviewer.job).toBe(templateById("security-reviewer").spec.job);
    expect(Object.keys(saved.support.tools).filter((id) => saved.support.tools[id] !== "off").sort()).toEqual(Object.keys(templateById("it-support").spec.tools).filter((id) => templateById("it-support").spec.tools[id] !== "off").sort());
    expect(saved.support.prompt.rules).toEqual(templateById("it-support").spec.prompt.rules);
    for (const spec of Object.values(saved)) expect(scopeWarnings(spec)).toEqual([]);
    expect(w.renamed).toEqual(["watch n1 Resource readings"]);
    expect(w.versions.every((version) => version.note.startsWith("BoxPilot brought it in line with its template"))).toBe(true);
  });

  it("gives Tech Support help.where where its tools and how-to rule are still BoxPilot's (helpWhere, M68)", () => {
    const shippedM110 = () => {
      const spec = before("it-support");
      spec.tools = { ...spec.tools, "help.where": "off", "firewall.status": "auto" };
      spec.prompt.rules = spec.prompt.rules.map((rule) => (rule.includes("help.where") ? "Answer a how-to question from docs.search, and name the page it gives." : rule));
      return spec;
    };
    const asShipped = shippedM110();
    // Its maker reworded the rule: the tools still change, the rule is theirs.
    const reworded = shippedM110();
    reworded.prompt.rules = reworded.prompt.rules.map((rule) => (rule.startsWith("Answer a how-to question") ? "Answer a how-to question from docs.search and say where to click." : rule));
    // Its maker turned another tool on: nothing changes.
    const added = shippedM110();
    added.tools["logs.query"] = "auto";
    const agents = [["shipped", asShipped], ["reworded", reworded], ["added", added]].map(([id, spec]) => ({ id, template: "it-support", spec: normalizeSpec(spec), nextRunAt: null }));
    const w = world(agents);
    w.migrateDefaults();
    expect(w.failures).toEqual([]);
    const saved = Object.fromEntries(w.versions.map((version) => [version.agentId, version.spec]));
    expect(Object.keys(saved).sort()).toEqual(["reworded", "shipped"]);
    expect(saved.shipped.tools).toMatchObject({ "help.where": "auto", "firewall.status": "off" });
    expect(saved.shipped.prompt.rules).toEqual(templateById("it-support").spec.prompt.rules);
    expect(scopeWarnings(saved.shipped)).toEqual([]);
    expect(saved.reworded.tools).toMatchObject({ "help.where": "auto", "firewall.status": "off" });
    expect(saved.reworded.prompt.rules).toContain("Answer a how-to question from docs.search and say where to click.");
  });

  it("leaves an agent whose maker changed those lines and tools as they made it", () => {
    const keeper = before("server-keeper");
    keeper.prompt.rules = ["Use calc and time.calc for the ages of things."];
    keeper.tools = { ...keeper.tools, "time.calc": "auto", "units.convert": "auto" };
    const support = before("it-support");
    for (const id of ["where.runs", "updates.status"]) support.tools[id] = "auto";
    const watch = before("resource-watch");
    watch.prompt.rules = ["Keep one note titled \"Readings\" with my own numbers."];
    const guide = before("house-guide");
    guide.budget = { ...guide.budget, runSeconds: 360 };
    const agents = [["keeper", "server-keeper", keeper], ["support", "it-support", support], ["watch", "resource-watch", watch], ["guide", "house-guide", guide]].map(([id, template, spec]) => ({ id, template, spec: normalizeSpec(spec), nextRunAt: null }));
    const w = world(agents, [{ agentId: "watch", id: "n1", title: "Readings" }]);
    w.migrateDefaults();
    expect(w.versions).toEqual([]);
    expect(w.renamed).toEqual([]);
  });
});
