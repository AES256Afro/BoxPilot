/**
 * The stand-in model's prompt cache against what llama-server did on the owner's server on
 * 2026-12-03 (M66.2): Qwen 3.5 4B, --parallel 1, --ctx-checkpoints 4, --cache-ram 1024, prompts of
 * an evaluation of the Server Keeper. Its next question reused the 2,329 tokens of tools and rules
 * when the tools were the same, from the slot or, after a planning call, from the prompt cache; none
 * when the tools differed; and no more with the notes moved above the question, since a hybrid model
 * resumes only from a checkpoint and those are made at a question's start and near a prompt's end.
 */
import { describe, expect, it } from "vitest";
import { charsPerToken, createSlot } from "./fake-model.mjs";

const tokens = (count, seed) => `${seed} `.repeat(Math.ceil((count * charsPerToken) / (seed.length + 1))).slice(0, count * charsPerToken);
const head = (tools) => `<|im_start|>system\n# Tools\n${tokens(1_400, tools)}\nYou are an agent.${tokens(900, "rules")}<|im_end|>\n`;
const question = (words, { notesFirst = false } = {}) => {
  const notes = `Your notes from earlier runs:\n${tokens(1_500, "notes")}`;
  const asked = `<question>\n${words}\n</question>`;
  const body = notesFirst ? [notes, tokens(600, `remembered ${words}`), asked] : [asked, notes, tokens(600, `remembered ${words}`)];
  return `<|im_start|>user\nThis is an evaluation question.\n\n${body.join("\n\n")}\n\nNow: 08:41<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n`;
};
const planner = (words) => `<|im_start|>system\nYou work out what a request asks for.${tokens(900, "planner")}<|im_end|>\n<|im_start|>user\n${words}<|im_end|>\n<|im_start|>assistant\n`;
const ask = (slot, prompt, written = "x") => {
  const reused = slot.admit(prompt);
  slot.hold(`${prompt}${written}`);
  return Math.floor(reused / charsPerToken);
};
const fixed = head("server_facts apps_list storage_health");
const headTokens = Math.floor(fixed.length / charsPerToken);

describe("the stand-in model's prompt cache, as llama-server keeps it for a hybrid model", () => {
  it("reuses the next question's tools and rules when they are the same bytes, and none of them when the tools differ", () => {
    const slot = createSlot();
    expect(ask(slot, fixed + question("Which apps are stopped?"))).toBe(0);
    expect(ask(slot, fixed + question("What is this server called?"))).toBe(headTokens);
    // A planning call between them: the prompt cache gives the head back.
    expect(ask(slot, planner("What OS?"))).toBe(0);
    expect(ask(slot, fixed + question("Which operating system?"))).toBe(headTokens);
    // The plan named other tools: the prompt differs from its first part on, and nothing is reused.
    expect(ask(slot, head("where_runs apps_list") + question("Where does Pi-hole run?"))).toBe(0);
  });

  it("reuses no more with the notes above the question: a hybrid model resumes only from a checkpoint", () => {
    const slot = createSlot();
    ask(slot, fixed + question("Which apps are stopped?", { notesFirst: true }));
    expect(ask(slot, fixed + question("What is this server called?", { notesFirst: true }))).toBe(headTokens);
  });

  it("keeps the head's checkpoint through a run of several calls, so the next run reuses it", () => {
    const slot = createSlot();
    let prompt = fixed + question("Which apps are stopped?");
    ask(slot, prompt, "<tool_call>apps_list</tool_call>");
    for (const output of ["twelve apps", "two stopped"]) {
      const grown = `${prompt}<tool_call>apps_list</tool_call><|im_end|>\n<|im_start|>user\n<tool_response>\n${tokens(400, output)}\n</tool_response><|im_end|>\n<|im_start|>assistant\n`;
      // Each call of a run carries the last one on: all of it is reused.
      expect(ask(slot, grown, "<tool_call>apps_list</tool_call>")).toBeGreaterThanOrEqual(Math.floor(prompt.length / charsPerToken));
      prompt = grown;
    }
    expect(ask(slot, planner("Server name?"))).toBe(0);
    expect(ask(slot, fixed + question("What is this server called?"))).toBe(headTokens);
  });

  it("forgets the oldest prompts past what its memory holds: two other long prompts and the head is read again", () => {
    const slot = createSlot();
    ask(slot, fixed + question("Which apps are stopped?"));
    ask(slot, head("where_runs apps_list") + question("Where does Pi-hole run?"));
    ask(slot, head("pihole_stats") + question("Is blocking on?"));
    ask(slot, head("calc apps_list") + question("How many apps?"));
    expect(ask(slot, fixed + question("What is this server called?"))).toBe(0);
    // A larger memory keeps it.
    const roomy = createSlot({ cacheTokens: 40_000 });
    ask(roomy, fixed + question("Which apps are stopped?"));
    ask(roomy, head("where_runs apps_list") + question("Where does Pi-hole run?"));
    ask(roomy, head("pihole_stats") + question("Is blocking on?"));
    expect(ask(roomy, fixed + question("What is this server called?"))).toBe(headTokens);
  });

  it("would keep notes in a message of their own only until the run's next call: a checkpoint near the head is thinned", () => {
    const notes = `<|im_start|>user\nYour notes from earlier runs:\n${tokens(1_500, "notes")}<|im_end|>\n`;
    const split = (words) => `${fixed}${notes}<|im_start|>user\n<question>\n${words}\n</question><|im_end|>\n<|im_start|>assistant\n`;
    const once = createSlot();
    ask(once, split("Which apps are stopped?"));
    // After a run of one call, the notes' own message is reused too.
    expect(ask(once, split("What is this server called?"))).toBe(headTokens + Math.floor(notes.length / charsPerToken));
    const run = createSlot();
    let prompt = split("Which apps are stopped?");
    ask(run, prompt, "<tool_call>apps_list</tool_call>");
    for (const output of ["twelve apps", "two stopped"]) {
      prompt = `${prompt}<tool_call>apps_list</tool_call><|im_end|>\n<|im_start|>user\n<tool_response>\n${tokens(400, output)}\n</tool_response><|im_end|>\n<|im_start|>assistant\n`;
      ask(run, prompt, "<tool_call>apps_list</tool_call>");
    }
    // After a run of several, only the head: the checkpoint at the notes' end lay within 8,192 tokens of it.
    expect(ask(run, split("What is this server called?"))).toBe(headTokens);
  });

  it("drops the head's checkpoint when a run grows past three spans of 8,192 tokens: the oldest goes", () => {
    const slot = createSlot();
    let prompt = fixed + question("Summarise the logs.");
    ask(slot, prompt, "<tool_call>logs_query</tool_call>");
    for (const output of ["first", "second", "third", "fourth"]) {
      prompt = `${prompt}<tool_call>logs_query</tool_call><|im_end|>\n<|im_start|>user\n<tool_response>\n${tokens(9_000, output)}\n</tool_response><|im_end|>\n<|im_start|>assistant\n`;
      ask(slot, prompt, "<tool_call>logs_query</tool_call>");
    }
    expect(ask(slot, fixed + question("What is this server called?"))).toBe(0);
  });

  it("checkpoints a question's start that is not the last one when it lies 8,192 tokens past the last checkpoint", () => {
    const turn = (words, count) => `<|im_start|>user\n${tokens(count, words)}<|im_end|>\n`;
    // The second question is neither the first nor the last; the third is long enough that the
    // checkpoints near the end fall after the two prompts part.
    const reuse = (first) => {
      const slot = createSlot();
      const early = `${fixed}${turn("first", first)}`;
      ask(slot, `${early}${turn("second", 100)}${turn("third", 700)}<|im_start|>assistant\n`);
      return { reused: ask(slot, `${early}${turn("other", 100)}<|im_start|>assistant\n`), early: Math.floor(early.length / charsPerToken) };
    };
    const far = reuse(9_000);
    expect(far.reused).toBe(far.early);
    expect(reuse(1_000).reused).toBe(headTokens);
  });

  it("always reads one token, and reads all of a prompt it shares nothing with", () => {
    const slot = createSlot();
    const prompt = fixed + question("Which apps are stopped?");
    ask(slot, prompt, "");
    expect(ask(slot, prompt)).toBe(Math.floor(prompt.length / charsPerToken) - 1);
    expect(ask(slot, "")).toBe(0);
    expect(ask(slot, "<|im_start|>user\nhi<|im_end|>\n")).toBe(0);
  });
});
