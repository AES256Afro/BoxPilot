/**
 * Training data that can be trusted (M70): the questions an agent is graded on never reach the book
 * it is trained on, in the same words or most of them; each request is on one side of the held-out
 * split, the same side every time; and the size report says what is short before a run is started.
 */
import { describe, expect, it } from "vitest";
import { actingRecords } from "./acting-export.mjs";
import { evalSets } from "./bench-sets.mjs";
import { trainingRecords } from "./examples-export.mjs";
import { templateById } from "./templates.mjs";
import { benchQuestions, bookReport, describeReport, heldOutShare, isEvaluationRequest, sizeTargets, splitOf } from "./training-split.mjs";

const keeper = { name: "Server Keeper", spec: templateById("server-keeper").spec };
const example = (id, request, extra = {}) => ({ id, request, plan: [{ step: "Read apps", tool: "apps.list" }], intent: null, signal: "thumbs-up", seed: false, createdAt: "2026-12-03T10:00:00.000Z", ...extra });

describe("the questions an agent is graded on", () => {
  it("are found in the same words, in other punctuation and case, and in most of the same words", () => {
    expect(isEvaluationRequest("Which BoxPilot apps are stopped?", benchQuestions)).toBe(true);
    expect(isEvaluationRequest("which boxpilot apps are STOPPED", benchQuestions)).toBe(true);
    // A word added or dropped is still the question the grader asks.
    expect(isEvaluationRequest("Which of the BoxPilot apps are stopped?", benchQuestions)).toBe(true);
    expect(isEvaluationRequest("Which drives are connected?", benchQuestions)).toBe(true);
  });

  it("are not found in a request that only shares a word or two with one", () => {
    expect(isEvaluationRequest("Is every container up, or has one exited?", benchQuestions)).toBe(false);
    expect(isEvaluationRequest("Back up Jellyfin tonight", benchQuestions)).toBe(false);
    // Two words match only exactly: "drives?" shares all its words with a bench question by chance.
    expect(isEvaluationRequest("drives?", benchQuestions)).toBe(false);
    expect(isEvaluationRequest("", benchQuestions)).toBe(false);
  });

  it("include every question of both bench sets", () => {
    expect(benchQuestions).toHaveLength(evalSets.builtin.length + evalSets.boundary.length);
  });

  it("never become training records, whether kept from an evaluation or asked in a person's words", () => {
    const book = [
      example("a", "Is every container up, or has one exited?"),
      example("b", "Which BoxPilot apps are stopped?"),
      example("c", "How full is the root filesystem as a percentage", { signal: "thumbs-up" }),
      // Kept from an evaluation run: left out whatever it says.
      example("d", "Tell me about the media share", { signal: "eval-passed" }),
      // The agent's own golden question, in its owner's words.
      example("e", "Has the nightly Nextcloud backup run?"),
    ];
    const records = trainingRecords({ agent: keeper, examples: book, evaluation: [...benchQuestions, "Did the nightly Nextcloud backup run?"] });
    expect(records.map((record) => record.messages[1].content.split("\n")[0])).toEqual(["Is every container up, or has one exited?"]);
  });

  it("never become acting records either, nor does any evaluation run", () => {
    // One faithful run (acting-export.test's), asked three ways: only the person's own question is kept.
    const steps = [
      { seq: 1, kind: "plan", name: "plan", state: "done", input: [{ step: "Read apps", tool: "apps.list" }, { step: "Answer", tool: null }], output: "", flags: {} },
      { seq: 2, kind: "model", name: "qwen", state: "done", input: [{ name: "apps_list", arguments: "{}" }], output: "Reading.", flags: {} },
      { seq: 3, kind: "tool", name: "apps.list", state: "done", input: {}, output: "jellyfin: running. nextcloud: stopped.", flags: {} },
      { seq: 4, kind: "model", name: "qwen", state: "done", input: [], output: "Nextcloud is stopped [T1].", flags: {} },
    ];
    const entry = (id, question, kind = "ask") => ({ run: { id, kind, question, state: "completed", trigger: {}, answer: "Nextcloud is stopped [T1].", flags: { check: { claims: 1, checked: 1, mismatches: 0, unsure: false } }, usage: {}, threadId: null }, steps, signal: "thumbs-up" });
    const records = actingRecords({ agent: keeper, runs: [entry("own", "Is every container up, or has one exited?"), entry("bench", "Which BoxPilot apps are stopped?"), entry("eval", "Is every container up, or has one exited?", "eval")], evaluation: benchQuestions });
    expect(records.map((record) => record.meta.runId)).toEqual(["own"]);
    expect(records[0].meta.split).toBe(splitOf("Is every container up, or has one exited?"));
  });
});

describe("the held-out split", () => {
  const requests = Array.from({ length: 2_000 }, (_, index) => `Request number ${index} about app ${index % 37}`);

  it("puts each request on the same side every time, whatever its case or punctuation", () => {
    for (const request of requests.slice(0, 50)) expect(splitOf(request)).toBe(splitOf(request.toUpperCase().replace(/ /g, "  ") + "?"));
  });

  it("holds out about the share it is set to", () => {
    const held = requests.filter((request) => splitOf(request) === "heldOut").length / requests.length;
    expect(held).toBeGreaterThan(heldOutShare - 0.04);
    expect(held).toBeLessThan(heldOutShare + 0.04);
  });

  it("gives two sides that do not overlap and together are the whole book", () => {
    const book = requests.slice(0, 120).map((request, index) => example(String(index), request));
    const all = trainingRecords({ agent: keeper, examples: book });
    const train = trainingRecords({ agent: keeper, examples: book, split: "train" });
    const heldOut = trainingRecords({ agent: keeper, examples: book, split: "heldOut" });
    const asked = (records) => records.map((record) => record.messages[1].content);
    expect(train.length + heldOut.length).toBe(all.length);
    expect(asked(train).filter((request) => asked(heldOut).includes(request))).toEqual([]);
    expect(train.every((record) => record.meta.split === "train")).toBe(true);
    expect(heldOut.every((record) => record.meta.split === "heldOut")).toBe(true);
  });
});

describe("the size report", () => {
  const record = (split, tools) => ({ meta: { split, tools } });

  it("says each target not met, in words", () => {
    const report = bookReport([record("train", ["apps_list"]), record("train", ["apps_list", "where_runs"]), record("heldOut", ["apps_list"])], { excluded: 3 });
    expect(report).toMatchObject({ train: 2, heldOut: 1, excluded: 3, perTool: { apps_list: 2, where_runs: 1 }, ready: false });
    expect(describeReport(report)).toBe([
      "2 to train on, 1 held out, 3 left out as evaluation questions",
      `Short: 2 records to train on, of the ${sizeTargets.train} a run is worth starting with`,
      `Short: 1 held out to check it on, of ${sizeTargets.heldOut}`,
      `Short: apps_list is in 2 plans, of ${sizeTargets.perTool}`,
      `Short: where_runs is in 1 plans, of ${sizeTargets.perTool}`,
    ].join("\n"));
  });

  it("is ready when every target is met", () => {
    const records = [
      ...Array.from({ length: sizeTargets.train }, () => record("train", ["apps_list"])),
      ...Array.from({ length: sizeTargets.heldOut }, () => record("heldOut", ["apps_list"])),
    ];
    expect(bookReport(records)).toMatchObject({ ready: true, short: [] });
    expect(describeReport(bookReport(records))).toMatch(/Every size target is met\.$/);
  });
});
