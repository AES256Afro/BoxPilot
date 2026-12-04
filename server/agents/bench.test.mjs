/**
 * The owner's first question, at the speed the owner's server measured on one thread: 20 tokens a
 * second read, 4 written (test/agents-bench.mjs). It timed out after 416 s on 2026-09-29, the call
 * after the plan cut off at 300 s while reading 22 tools' schemas. Here it must finish, within the
 * run's limits, with every call after the first to act reading only what it added. The table goes
 * to the log, so CI shows the numbers.
 */
import { describe, expect, it } from "vitest";
import { benchPicture, createBench, describeBenchImage, describe as table, ownerQuestion, runOwnerQuestion } from "../../test/agents-bench.mjs";
import { charsPerToken, renderPrompt } from "./fake-model.mjs";
import { budgetCeilings } from "./spec.mjs";

describe("the owner's first question, at 20 tokens a second read and 4 written", () => {
  it("finishes within the run's limits, reading each prompt's shared start once", async () => {
    const result = await runOwnerQuestion({ promptPerSecond: 20, generatePerSecond: 4 });
    console.log(table(result, `"${ownerQuestion}" at 20 tokens a second read, 4 written (one thread on the owner's server)`));
    expect(result.run.state).toBe("completed");
    expect(result.run.answer).toMatch(/backup drive/);
    // Well inside the 15-minute run, and every call inside the old 300 s one.
    // M47 added six tools to the Keeper's planner list, about 150 tokens: 7 s at 20 a second.
    // M66.2: the Keeper's set for a question is ten tools, two more than this plan named (about
    // 190 tokens, 10 s here), so that the next question reads them from the cache (below).
    expect(result.wallMs).toBeLessThan(330_000);
    expect(result.wallMs).toBeLessThan(budgetCeilings.runSeconds.default * 1000);
    for (const call of result.calls) expect(call.seconds, call.call).toBeLessThan(150);
    // The plan reads its own small prompt; the calls that act carry 10 of the 28 tools, and each
    // reads only what the last one added. Since M40 the planner lists what each tool is for, and
    // the reads state their facts outright (a drive's device, attachment and size on its line), so
    // both are a little longer: read once, then cached.
    const [plan, first, ...later] = result.calls;
    expect(plan).toMatchObject({ call: "plan", tools: 0 });
    // M47: four more tool lines in the Keeper's planner list (about 100 tokens).
    // M47.6: three more (about 45 tokens). M51.1: one more, and a step to cite it (about 30 tokens).
    // M110: the server's own day beside the time (about 12 tokens).
    expect(plan.promptTokens).toBeLessThan(1_220);
    expect(first.tools).toBe(10);
    // M110: the day line, and what storage.health and backups.status return in their own descriptions (about 50 tokens).
    // M66.2: server.facts and baselinewatch.digest, which its steps name (about 190 tokens).
    expect(first.promptTokens).toBeLessThan(2_650);
    for (const call of later) {
      expect(call.tools).toBe(10);
      expect(call.readTokens, call.call).toBeLessThan(700);
      expect(call.cachedTokens, call.call).toBeGreaterThan(first.promptTokens);
    }
    expect(result.run.usage.cachedTokens).toBeGreaterThan(result.run.usage.readTokens);
  });
});

describe("the owner's next question, right after the first (M66.2)", () => {
  it("reads the tools and the rules from the cache though its plan named other tools, and only its own words after them", async () => {
    const bench = await createBench({ promptPerSecond: 20, generatePerSecond: 4 });
    try {
      const first = await bench.ask(ownerQuestion);
      expect(first.run.state).toBe("completed");
      // A plan of one read, inside the Keeper's set for a question: the set stays the same bytes.
      bench.h.fake.state.script = (body) => {
        if (body.response_format?.json_schema?.name === "understanding") return { understanding: { goal: "Say how full the disks are", subject: "the disks", constraints: [], confidence: 0.9, clarify: null, plan: [{ step: "Read the drives", tool: "storage_health" }, { step: "Answer", tool: null }] } };
        if (!(body.messages ?? []).some((message) => message.role === "tool")) return { toolCalls: [{ name: "storage_health", arguments: {} }] };
        return { content: "The root disk is 58% full [T1]." };
      };
      const next = await bench.ask("How full are the disks?");
      console.log(table(next, "The next question, right after"));
      expect(next.run.state).toBe("completed");
      const [plan, act] = next.calls;
      expect(plan.call).toBe("plan");
      expect(act.tools).toBe(first.calls[1].tools);
      expect(next.requests[1].tools).toEqual(first.requests[1].tools);
      expect(next.requests[1].messages[0]).toEqual(first.requests[1].messages[0]);
      // The head of its first call to act, the tools and the rules, came from the cache.
      const head = Math.floor(renderPrompt({ messages: [first.requests[1].messages[0]], tools: first.requests[1].tools }).length / charsPerToken) - 10;
      expect(act.cachedTokens).toBeGreaterThanOrEqual(head);
      expect(act.readTokens).toBeLessThan(act.promptTokens - head + 10);
    } finally {
      await bench.close();
    }
  });
});

describe("an image from #agent-files, the way agents-bench describes one on the real model (M40.6)", () => {
  it("is a real PNG, queued in quiet hours, sent to the model, and its description kept", async () => {
    const png = benchPicture();
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(160);
    const result = await describeBenchImage({ png });
    expect(result.state).toBe("completed");
    expect(result.described).toBe(true);
    expect(result.text).toContain(`What it shows, as the model described it: A picture (image/png, ${png.length} bytes).`);
    expect(result.vision).toMatchObject({ vision: true, reason: "it described an image" });
  });
});
