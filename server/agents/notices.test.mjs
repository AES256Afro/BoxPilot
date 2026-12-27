/**
 * What an agent may tell the owner (audit 2026-12-27): of 50 notices in a month, 44 repeated a
 * problem the owner knew of and two said that all was well.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { createAgentNotices } from "./notices.mjs";
import { alertProblems, problemsIn } from "./problems.mjs";

const dayMs = 86_400_000;
const names = ["jellyfin", "pi-hole", "watcher"];
const said = (text, options) => problemsIn(text, { names, ...options }).map((problem) => `${problem.subject} ${problem.kind}`);

describe("what a text says is wrong, and with what", () => {
  it("reads the same problem in different words", () => {
    for (const text of ["Container bp-watcher is unhealthy.", "watcher failed its health check (health check failed on port 8790).", "Watcher keeps restarting."]) expect(said(text)).toEqual(["watcher unhealthy"]);
    for (const text of ["Drive /dev/sda SMART critical", "USB drive /dev/sda1 is failing", "/dev/sda has 92 media errors", "/dev/sda is developing errors"]) expect(said(text)).toEqual(["/dev/sda drive"]);
    expect(said("Pihole container is not running.")).toEqual(["pi-hole stopped"]);
  });

  it("gives each problem to the thing named beside it, and one that names nothing to the thing before", () => {
    expect(said("Drive /dev/sda SMART critical, watcher unhealthy")).toEqual(["/dev/sda drive", "watcher unhealthy"]);
    expect(said("1) Container bp-watcher is unhealthy. 2) /dev/sda has media errors; data on /mnt/media is at risk.")).toEqual(["watcher unhealthy", "/dev/sda drive", "/mnt/media backup"]);
    expect(said("Look at jellyfin. It is not running.")).toEqual(["jellyfin stopped"]);
    expect(said("The server lost power for 55 minutes.")).toEqual(["server power"]);
  });

  it("finds none in what is said not to be wrong", () => {
    for (const text of ["No errors, 0 failed jobs.", "Jellyfin is running and healthy.", "Blocking on, 17.7% blocked. Both upstreams answer."]) expect(said(text)).toEqual([]);
  });

  it("reads BoxPilot's own alerts by key and title, without the agents' notices or one about a person's automation", () => {
    const alerts = alertProblems({
      "storage.smart:/dev/sda": { title: "Disk /dev/sda reports SMART problems", notified: true },
      "docker.unhealthy:bp-watcher": { title: "Container bp-watcher is unhealthy", notified: false },
      "agent.important:a1": { title: "Keeper: /dev/sda is failing", notified: true },
      "automation.failed:x": { title: "An automation failed", notified: true, actorId: "someone" },
    });
    expect(alerts.map((alert) => [alert.key, alert.told, alert.problems.map((problem) => `${problem.subject} ${problem.kind}`)])).toEqual([
      ["storage.smart:/dev/sda", true, ["/dev/sda drive"]], ["docker.unhealthy:bp-watcher", false, ["watcher unhealthy"]],
    ]);
  });
});

describe("a notice", () => {
  let at; let settings; let reads; let doubted;
  const make = () => createAgentNotices({
    state: { getSetting: (key, fallback) => settings[key] ?? fallback, setSetting: (key, value) => { settings[key] = value; } },
    now: () => new Date(at), limits: { noticeRepeatMs: 7 * dayMs }, installedApps: async () => names, readsOf: () => reads, doubted: () => doubted,
  });
  const run = { id: "run-1", kind: "ask", trigger: null, question: null };
  /** Weigh a notice and, when it goes, keep it as told. */
  async function say(title, message, by = "a1") {
    const notices = make();
    const weighed = await notices.weigh(run, { title, message });
    if (!weighed.refusal) await notices.noteTold(by, { title, message });
    return weighed;
  }
  beforeEach(() => { at = Date.UTC(2026, 11, 10); settings = {}; reads = []; doubted = false; });

  it("that says nothing is wrong is not sent, nor one about apps the owner stopped", async () => {
    expect((await say("Status check complete", "Blocking on. Both upstreams answer. Lists are fresh.")).refusal).toMatch(/nothing is wrong/);
    expect((await say("Two apps stopped", "Stopped on purpose by the owner: jellyfin, watcher. Not faults.")).refusal).toMatch(/nothing is wrong/);
    expect((await say("Jellyfin update", "Jellyfin 10.11 is out.")).refusal).toBeNull();
  });

  it("about a problem already told is not sent for a week, whichever agent says it and in whatever words", async () => {
    expect((await say("Container down", "Container bp-pi-hole is not running.")).refusal).toBeNull();
    at += 6 * dayMs;
    expect((await say("Pi-hole stopped", "Pihole shows blocking on, but its container is not running.", "a2")).refusal).toBe('Not sent: the owner was told of this on 2026-12-10 ("Container down"). It is told again after 7 days, or when its figures change. Say in your answer what has changed since.');
    at += 2 * dayMs;
    expect((await say("Pi-hole stopped", "Pi-hole is not running.")).refusal).toBeNull();
  });

  it("is sent when it names something else, another problem, or a count that grew by half", async () => {
    await say("Drive", "/dev/sda has 8 media errors.");
    expect((await say("Drive", "/dev/sda has 9 media errors.")).refusal).toMatch(/already|told of this/);
    expect((await say("Drive", "/dev/sda has 87 media errors.")).refusal).toBeNull();
    expect((await say("Drives", "/dev/sda has 87 media errors and /dev/sdb is failing.")).refusal).toBeNull();
    expect((await say("Jellyfin", "Jellyfin is not running.")).refusal).toBeNull();
    expect((await say("Jellyfin", "Jellyfin has no backup.")).refusal).toBeNull();
  });

  it("is not sent for what BoxPilot's own live alert told the owner, and is when that alert never reached them", async () => {
    settings.healthAlertsState = { "storage.smart:/dev/sda": { title: "Disk /dev/sda reports SMART problems", notified: true } };
    expect((await say("Drive failing", "USB drive /dev/sda is failing.")).refusal).toMatch(/BoxPilot has told the owner of this itself \("Disk \/dev\/sda reports SMART problems"\)/);
    settings.healthAlertsState["storage.smart:/dev/sda"].notified = false;
    expect((await say("Drive failing", "USB drive /dev/sda is failing.")).refusal).toBeNull();
  });

  it("with a problem of no name is the same one only in much the same words", async () => {
    await say("Job failed", "The nightly import job failed with an error.");
    expect((await say("Job failed", "The nightly import job failed again with an error.")).refusal).toMatch(/told of this/);
    expect((await say("Sync broken", "Calendar synchronisation reports a critical problem.")).refusal).toBeNull();
  });

  it("that does not match what the run read is held back once with what differs, then sent as unsure", async () => {
    reads = [{ id: "R1", title: "storage.health", text: "- /dev/sdb: USB drive, 2 TB. SMART: critical, 12 media errors." }];
    const first = await say("Drive failing", "/dev/sdc is failing.");
    expect(first).toMatchObject({ mismatch: true, refusal: expect.stringMatching(/Not sent yet.*does not mention \/dev\/sdc/) });
    expect((await say("Drive failing", "/dev/sdb is failing.")).unsure).toBeUndefined();
    doubted = true;
    expect(await say("Drive failing", "/dev/sdc is failing.")).toEqual({ refusal: null, unsure: true });
  });

  it("from a scheduled run that read nothing is not sent; a person's question or a webhook may be all it needs", async () => {
    const notices = make();
    const notice = { title: "Jellyfin", message: "Jellyfin is not running." };
    for (const kind of ["schedule", "event"]) expect((await notices.weigh({ ...run, kind }, notice)).refusal).toMatch(/has read nothing yet/);
    for (const kind of ["ask", "webhook", "continue"]) expect((await notices.weigh({ ...run, kind }, notice)).refusal).toBeNull();
  });
});

describe("in the service", () => {
  let h;
  beforeEach(async () => { h = await createAgentsHarness(); h.enable(); });
  afterEach(async () => { await h.close(); });
  const owner = () => h.caller("owner");
  const telling = (message) => { h.fake.state.script = (body) => (body.messages.some((entry) => entry.role === "tool") ? { content: "Done [T1]." } : { toolCalls: [{ name: "notify_owner", arguments: { title: "Look at this", message } }] }); };
  const ask = async (agent) => { h.service.startRun(owner(), agent.id, { kind: "ask", question: "Anything wrong?" }); return h.runNext(); };

  it("a second agent does not tell the owner what the first one did, and its trace says why", async () => {
    const first = h.service.createAgent(owner(), { template: "server-keeper" });
    const second = h.service.createAgent(owner(), { template: "server-keeper", name: "Second keeper" });
    telling("sdb has 40 reallocated sectors and is failing");
    await ask(first);
    expect(h.told).toHaveLength(1);
    telling("The drive /dev/sdb is failing, with 41 sectors reallocated.");
    const run = await ask(second);
    expect(h.told).toHaveLength(1);
    expect(run.steps.find((step) => step.kind === "notify")).toMatchObject({ state: "refused", output: expect.stringContaining("the owner was told of this on 2026-09-29") });
    // Refused, it cost neither the agent's cooldown nor the day's count.
    expect(h.state.getSetting("agentsNotified", {})[second.id]).toBeUndefined();
  });

  it("a notice held back once for not matching what the run read says so when it is sent", async () => {
    const agent = h.service.createAgent(owner(), { template: "server-keeper" });
    const notice = { name: "notify_owner", arguments: { title: "Drive failing", message: "/dev/sdz is failing." } };
    h.fake.state.script = (body) => {
      const read = body.messages.filter((entry) => entry.role === "tool").length;
      if (read === 0) return { toolCalls: [{ name: "storage_health", arguments: {} }] };
      return read < 3 ? { toolCalls: [read === 1 ? notice : { ...notice, arguments: { ...notice.arguments, message: "/dev/sdz is failing now." } }] } : { content: "Done." };
    };
    const run = await ask(agent);
    const [held, sent] = run.steps.filter((step) => step.kind === "notify");
    expect(held).toMatchObject({ state: "refused", output: expect.stringContaining("does not mention /dev/sdz") });
    expect(sent.state).toBe("done");
    expect(h.told).toHaveLength(1);
    expect(JSON.stringify(h.told[0])).toContain("/dev/sdz is failing now. (BoxPilot could not match all of this to what the agent read.)");
  });
});
