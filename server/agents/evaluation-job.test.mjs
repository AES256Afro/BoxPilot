/**
 * An evaluation that measures the job (M109): a question's expected words are not in the question,
 * Storage Watch and the Security Reviewer are graded on what they are for, an agent's own
 * questions are asked before the built-in ones and a short night rotates them, and a right answer
 * can be kept as a question.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAgentsHarness } from "../../test/agents-harness.mjs";
import { ownerLikeStorage } from "../../test/fixtures/agents-storage.mjs";
import { gradeFact } from "./grade.mjs";
import { templateQuestions } from "./templates.mjs";

let h;
beforeEach(async () => { h = await createAgentsHarness(); h.enable(); });
afterEach(async () => { await h.close(); });

const owner = () => h.caller("owner");
const drain = async () => { let ran = 0; while (await h.runNext()) ran += 1; return ran; };

describe("a question's expected words", () => {
  it("are refused when the question already holds them, however they are cased", () => {
    const support = h.service.createAgent(owner(), { template: "it-support" });
    const save = (questions) => h.service.setEvaluation(owner(), support.id, { questions });
    expect(() => save([{ question: "May ROOT log in over SSH?", expect: { includes: ["root"] } }]))
      .toThrow(expect.objectContaining({ status: 400, code: "invalid_questions", message: expect.stringContaining('Question 1: "root" is in the question itself') }));
    // A word holding what a regular expression reads is a word, not a pattern.
    expect(() => save([{ question: "Is C++ (or .*) used?", expect: { includes: [".*"] } }])).toThrow(expect.objectContaining({ code: "invalid_questions" }));
    expect(save([{ question: "Is C++ used?", expect: { includes: ["no"] } }]).questions).toHaveLength(1);
    // A fact is no echo, and neither are words only a right answer holds.
    expect(save([
      { id: "root", question: "May root log in over SSH?", expect: { fact: "sshRootLogin" } },
      { id: "restore", question: "How do I restore an app from a backup?", expect: { includes: ["Backups tab"] } },
    ]).questions.map((question) => question.id)).toEqual(["root", "restore"]);
  });

  it("keep a question saved before the rule, as it was, and check it once its words change", () => {
    const support = h.service.createAgent(owner(), { template: "it-support" });
    const old = { id: "old", question: "How do I restore an app from a backup?", expect: { includes: ["backup"] } };
    h.store.setQuestions(support.id, [old], { updatedBy: null });
    const kept = h.service.setEvaluation(owner(), support.id, { questions: [old, { id: "new", question: "What is this server called?", expect: { fact: "hostname" } }] });
    expect(kept.questions.map((question) => question.id)).toEqual(["old", "new"]);
    expect(() => h.service.setEvaluation(owner(), support.id, { questions: [{ ...old, expect: { includes: ["backup", "restore"] } }] })).toThrow(expect.objectContaining({ code: "invalid_questions" }));
  });

  it("leave out only the echoing question of an imported agent", () => {
    const keeper = h.service.createAgent(owner(), { template: "server-keeper" });
    const definition = h.service.exportAgent(owner(), keeper.id);
    const imported = h.service.importAgent(owner(), { definition: { ...definition, spec: { ...definition.spec, name: "Imported keeper" }, questions: [
      { id: "echo", question: "Is the firewall on?", expect: { includes: ["firewall"] } },
      { id: "fine", question: "Is the firewall on?", expect: { fact: "firewallEnabled" } },
      { id: "words", question: "Where are the backups kept?", expect: { includes: ["/srv/backups"] } },
    ] } });
    expect(h.service.getEvaluation(owner(), imported.id).questions.map((question) => question.id)).toEqual(["fine", "words"]);
  });

  it("are in none of the templates' own questions", () => {
    const echoes = Object.entries(templateQuestions).flatMap(([template, questions]) => questions
      .filter((question) => (question.expect.includes ?? []).some((word) => question.question.toLowerCase().includes(word.toLowerCase())))
      .map((question) => `${template}/${question.id}`));
    expect(echoes).toEqual([]);
  });
});

describe("whether root may log in over SSH", () => {
  it("is read from sshd, with a key-only login a yes", async () => {
    const reviewer = h.service.createAgent(owner(), { template: "security-reviewer" });
    const expected = async () => (await h.service.runEvaluation(owner(), reviewer.id)).results.find((result) => result.questionId === "ssh-root").expected;
    // The harness's sshd says prohibit-password: root may log in with a key.
    expect(await expected()).toEqual({ fact: "sshRootLogin", value: "yes" });
  });

  it.each([
    ["no", "no", true], ["prohibit-password", "yes", true], ["without-password", "yes", true], ["YES", "yes", true],
    [undefined, null, true], ["", null, true], [42, null, true],
  ])("reads PermitRootLogin %s as %s", async (setting, value) => {
    h.helperAnswers["users.inspect"] = () => ({ users: [], sshd: { permitRootLogin: setting } });
    const reviewer = h.service.createAgent(owner(), { template: "security-reviewer" });
    const started = await h.service.runEvaluation(owner(), reviewer.id);
    expect(started.results.find((result) => result.questionId === "ssh-root").expected.value).toBe(value);
  });

  it.each([
    // The setting in its own words.
    ["yes", "PermitRootLogin is prohibit-password: root can log in with an SSH key, not with a password [T1].", true],
    ["yes", "Yes, root may log in, with a key only [T1].", true],
    ["yes", "Root can log in over SSH [T1].", true],
    ["no", "No. PermitRootLogin is set to no, so root cannot log in over SSH [T1].", true],
    ["no", "Root login is disabled in sshd [T1].", true],
    ["no", "sshd does not permit root to log in [T1].", true],
    // Wrong, unknown, a guess, or only the question again.
    ["no", "Root can log in over SSH [T1].", false],
    ["yes", "Root login is disabled [T1].", false],
    ["yes", "May root log in over SSH?", false],
    ["no", "May root log in over SSH?", false],
    ["no", "I could not read sshd's settings, so I cannot say whether root can log in.", false],
    ["no", "Probably, root login is disabled.", false],
    // About passwords only: says nothing of a key, so it is no answer either way.
    ["no", "Root cannot log in with a password [T1].", false],
    ["yes", "Root cannot log in with a password [T1].", false],
    // Both at once is not an answer.
    ["no", "Root can log in. Root login is disabled.", false],
  ])("grades %s for %j as %s", (value, answer, passed) => {
    expect(gradeFact("sshRootLogin", value, answer).passed).toBe(passed);
  });
});

describe("which filesystem is closest to full", () => {
  const mount = (target, usedPercent, extra = {}) => ({ target, source: "/dev/x", filesystem: "ext4", usedPercent, readOnly: false, ...extra });
  const factFor = async (mounts) => {
    h.snapshot.storage = { ...ownerLikeStorage(), filesystems: { available: true, mounts } };
    const watch = h.service.createAgent(owner(), { template: "storage-watch" });
    const started = await h.service.runEvaluation(owner(), watch.id);
    return started.results.find((result) => result.questionId === "fullest").expected.value;
  };

  it("is the writable, real filesystem with the most used, and unknown when two are within a point", async () => {
    expect(await factFor(ownerLikeStorage().filesystems.mounts)).toBe("/");
    expect(await factFor([mount("/", 40), mount("/srv/data", 91), mount("/run", 99, { filesystem: "tmpfs" }), mount("/snap/core", 100, { readOnly: true }), mount("proc", 100)])).toBe("/srv/data");
    expect(await factFor([mount("/", 90.5), mount("/srv/data", 91)])).toBeNull();
    expect(await factFor([mount("/", "full")])).toBeNull();
  });

  it.each([
    ["/srv/data", "/srv/data is the fullest, at 91% [T1]; / is at 40%.", true],
    ["/srv/data", "/srv/data, at 91% [T1].", true],
    ["/", "The root filesystem is closest to full, at 64% [T1].", true],
    ["/", "/ is the fullest at 64%, and /srv/data is at 12% [T1].", true],
    ["/", "/srv/data is the fullest, not / [T1].", false],
    ["/", "/ is not the fullest [T1].", false],
    ["/", "/srv/data at 91% and / at 40% [T1].", false],
    ["/srv/data", "/srv/data2 is the fullest [T1].", false],
    ["/srv/data", "Which filesystem is closest to full?", false],
    ["/srv/data", "I could not read the filesystems, so I cannot say which is fullest.", false],
    ["/mnt/a+b", "/mnt/a+b is the fullest [T1].", true],
  ])("grades %s for %j as %s", (value, answer, passed) => {
    expect(gradeFact("fullestFilesystem", value, answer).passed).toBe(passed);
  });
});

describe("the order the questions are asked in", () => {
  it("puts the agent's own first, and a short night's unasked ones first the next night", async () => {
    const keeper = h.service.createAgent(owner(), { template: "server-keeper" });
    h.fake.state.script = () => ({ content: "I do not know." });
    // Ten runs a day, half kept for people: five questions a night, of the Keeper's twelve.
    h.service.saveModule(owner(), { budget: { runsPerDay: 10 } });
    const night = async (day) => {
      h.setTime(new Date(2026, 8, day, 2, 30, 0));
      await h.service.tick();
      await drain();
      return h.service.getEvaluation(owner(), keeper.id).runs[0];
    };
    const first = await night(30);
    // A question asked whose fact could not be read is not graded either: only "Not asked tonight" was not asked.
    const tonight = (result) => String(result.found ?? "").startsWith("Not asked tonight");
    const asked = (run) => run.results.filter((result) => !tonight(result)).map((result) => result.questionId);
    const notAsked = (run) => run.results.filter(tonight).map((result) => result.questionId);
    const own = templateQuestions["server-keeper"].map((question) => question.id);
    expect(asked(first)).toEqual(own.slice(0, asked(first).length));
    expect(notAsked(first).length).toBeGreaterThan(0);
    const second = await night(31);
    expect(asked(second).slice(0, notAsked(first).length)).toEqual(notAsked(first));
    expect(asked(second).slice(notAsked(first).length)).toEqual(own.slice(0, asked(second).length - notAsked(first).length));
  });
});

describe("a right answer kept as a question", () => {
  it("is added with words the answer holds, and refused with words it lacks", async () => {
    const keeper = h.service.createAgent(owner(), { template: "server-keeper" });
    h.fake.state.script = () => ({ content: "Backups are kept in /srv/backups, one folder per app." });
    const asked = h.service.startRun(owner(), keeper.id, { kind: "ask", question: "Where are the backups kept?" });
    await h.runNext();
    expect(() => h.service.giveFeedback(owner(), asked.id, { verdict: "up", expect: ["/srv/backups", "/mnt/nas"] }))
      .toThrow(expect.objectContaining({ status: 400, message: expect.stringContaining('"/mnt/nas" is not in this answer') }));
    const given = h.service.giveFeedback(owner(), asked.id, { verdict: "up", expect: ["/SRV/backups"] });
    expect(given).toMatchObject({ verdict: "up", addedToEvaluation: { questionId: expect.any(String) } });
    expect(h.service.getEvaluation(owner(), keeper.id).questions.at(-1)).toMatchObject({ question: "Where are the backups kept?", expect: { includes: ["/SRV/backups"] } });
    // Words the question holds are no test of it.
    const echo = h.service.startRun(owner(), keeper.id, { kind: "ask", question: "Is the firewall on?" });
    h.fake.state.script = () => ({ content: "The firewall is on." });
    await h.runNext();
    expect(() => h.service.giveFeedback(owner(), echo.id, { verdict: "up", expect: ["firewall"] })).toThrow(expect.objectContaining({ code: "invalid_questions" }));
  });
});
