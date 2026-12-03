/**
 * The runner's calls on a run it holds: each proves the run's lease, a heartbeat stops a run that
 * a pause or the kill switch caught while it ran, and the steps the runner reports are kept, redacted,
 * with the model's intent and plan checked against the tools the run was offered. Part of the agents
 * service (service.mjs), which hands it what it uses (M70: moved out of service.mjs).
 */
import { sanitizeUntrusted } from "../../packages/harness/src/index.mjs";
import { clip, finite, refuse } from "./common.mjs";
import { readUnderstanding, understandingSummary } from "./intent.mjs";
import { budgetCeilings } from "./spec.mjs";

/**
 * @param {{
 *   store: any, limits: any, now: BoxPilot.Agents.Now, redact: BoxPilot.Agents.Redact,
 *   emit: BoxPilot.Agents.Emit, noteRunner: (runnerId: string, usage?: any) => void,
 *   moduleSettings: () => any, modulePaused: (settings?: any) => boolean, agentPaused: (agent: any) => boolean,
 *   offeredTools: (run: any, spec: any, agent: any) => any, runEnded: (run: any) => void,
 * }} deps
 */
export function createAgentRunCalls({ store, limits, now, redact, emit, noteRunner, moduleSettings, modulePaused, agentPaused, offeredTools, runEnded }) {
  /** Every runner call on a run proves it holds the run's lease; a finished run is told to stop. */
  function heldRun(runId, lease) {
    const run = store.getRun(runId);
    if (!run || !store.holdsLease(runId, lease)) refuse(409, "This runner does not hold that run", "lease_lost");
    if (run.state !== "running") refuse(409, `The run is ${run.state}`, "run_stopped");
    return run;
  }

  /**
   * Why a running run must stop because of a pause, or null: Agents turned off or paused (the model
   * stops too, as it does once nothing runs), or its own agent paused (the model stays for the
   * others; the call it was making is closed). The owner's rule is that everything pauses, not
   * only what waits (2026-10 sweep).
   */
  function pausedWhile(run) {
    const settings = moduleSettings();
    if (!settings.enabled) return { reason: "Agents were turned off while it ran", stopModel: true };
    if (modulePaused(settings)) return { reason: "Agents were paused while it ran", stopModel: true };
    if (["index", "describe"].includes(run.kind)) return null;
    const agent = store.getAgent(run.agentId);
    return agent && agentPaused(agent) ? { reason: `${agent.name} was paused while it ran`, stopModel: false } : null;
  }

  function runnerHeartbeat(runId, lease, { usage = null, runnerId = null } = {}) {
    if (runnerId) noteRunner(runnerId, usage);
    const run = store.getRun(runId);
    if (!run || !store.holdsLease(runId, lease)) return { continue: false, reason: "lease_lost", stopModel: false };
    if (run.state !== "running") return { continue: false, reason: run.state, stopModel: run.state === "killed" };
    const spec = store.getVersion(run.agentId, run.version)?.spec;
    if (now().getTime() > Date.parse(run.startedAt) + (spec?.budget?.runSeconds ?? budgetCeilings.runSeconds.default) * 1000 + limits.runGraceMs) {
      runEnded(store.finishRun(run.id, { state: "timeout", reason: "It ran past its time limit and was stopped." }));
      return { continue: false, reason: "timeout", stopModel: false };
    }
    const paused = pausedWhile(run);
    if (paused) {
      runEnded(store.finishRun(run.id, { state: "cancelled", reason: paused.reason }));
      return { continue: false, reason: "paused", stopModel: paused.stopModel };
    }
    store.extendLease(runId, limits.leaseMs);
    return { continue: true };
  }

  /** The runner's own steps: the model's words and timing, and the model starting or stopping. */
  function runnerSteps(runId, lease, steps) {
    const run = heldRun(runId, lease);
    const list = Array.isArray(steps) ? steps.slice(0, 10) : [];
    if (store.countSteps(run.id, "model") + list.length > limits.modelStepsPerRun) refuse(409, "This run has sent as many steps as it may", "too_many_steps");
    const saved = [];
    for (const step of list) {
      if (step?.kind === "intent") { saved.push(...intentSteps(run, step)); continue; }
      if (!step || !["model", "system"].includes(step.kind)) continue;
      const added = store.addStep(run.id, {
        kind: step.kind,
        name: clip(String(step.name ?? step.kind).replace(/[\u0000-\u001f\u007f]/g, " "), 120),
        state: ["done", "failed"].includes(step.state) ? step.state : "done",
        output: step.text === undefined || step.text === null ? null : redact(clip(String(step.text), limits.stepTextChars)),
        input: Array.isArray(step.toolCalls) ? step.toolCalls.slice(0, 8).map((call) => ({ name: clip(String(call?.name ?? ""), 80), arguments: redact(clip(String(call?.arguments ?? ""), 600)) })) : null,
        durationMs: Math.round(finite(step.durationMs, 3_600_000)),
        tokensIn: Math.round(finite(step.tokensIn, 1e7)) || null,
        tokensOut: Math.round(finite(step.tokensOut, 1e7)) || null,
        flags: step.kind === "system" && typeof step.detail === "string" ? { detail: clip(step.detail, 300) } : {},
      });
      if (added) { saved.push(added); emit(run.id, "step", added); }
    }
    return { saved: saved.length };
  }

  /**
   * The intent and the plan the model returned before acting: checked (known fields, bounded text,
   * only tools this run was offered), kept as two steps the trace shows, and the confidence kept on
   * the run for escalation. A reply that did not parse is a failed intent step; the run goes on.
   */
  function intentSteps(run, step) {
    const agent = store.getAgent(run.agentId, { includeDeleted: true });
    const spec = store.getVersion(run.agentId, run.version)?.spec ?? agent?.spec;
    const offered = spec && agent ? offeredTools(run, spec, agent).map((tool) => tool.fn) : [];
    const timing = { durationMs: Math.round(finite(step.durationMs, 3_600_000)), tokensIn: Math.round(finite(step.tokensIn, 1e7)) || null, tokensOut: Math.round(finite(step.tokensOut, 1e7)) || null };
    const read = readUnderstanding(step.understanding ?? step.text ?? null, { offered });
    const added = [];
    if (read.problem) {
      const failed = store.addStep(run.id, { kind: "intent", name: "understood", state: "failed", output: read.problem, ...timing });
      if (failed) added.push(failed);
    } else {
      const { understanding } = read;
      // What the model wrote back is its own words about untrusted input: redacted before it is kept.
      const clean = (text) => sanitizeUntrusted(text, { maxChars: 400, redact }).text;
      const intent = { goal: clean(understanding.goal), subject: clean(understanding.subject), constraints: understanding.constraints.map(clean), tools: understanding.tools, confidence: understanding.confidence, clarify: understanding.clarify ? clean(understanding.clarify) : null };
      const plan = understanding.plan.map((entry) => ({ step: clean(entry.step), tool: entry.tool }));
      // The examples the planner was shown (M46): which, and why each was picked.
      const examples = (Array.isArray(step.examples) ? step.examples : []).slice(0, 5)
        .filter((entry) => entry && typeof entry.key === "string")
        .map((entry) => ({ key: entry.key.slice(0, 64), why: ["nearest", "contrast", "diverse"].includes(entry.why) ? entry.why : "nearest" }));
      const shown = examples.length ? `; planned with ${examples.length} ${examples.length === 1 ? "example" : "examples"}` : "";
      const first = store.addStep(run.id, { kind: "intent", name: "understood", input: intent, output: `${understandingSummary(intent)}${shown}`, flags: { confidence: intent.confidence, ...(read.dropped.length ? { dropped: read.dropped } : {}), ...(examples.length ? { examples } : {}) }, ...timing });
      // A question asked back ends the run before any plan is followed, so none is shown.
      const second = intent.clarify ? null : store.addStep(run.id, { kind: "plan", name: "plan", input: plan, output: plan.map((entry, index) => `${index + 1}. ${entry.step}${entry.tool ? ` (${entry.tool})` : ""}`).join("\n") || "No steps: answer from what it can read." });
      store.mergeRunFlags(run.id, { confidence: intent.confidence });
      for (const entry of [first, second]) if (entry) added.push(entry);
    }
    for (const entry of added) emit(run.id, "step", entry);
    return added;
  }

  return { heldRun, runnerHeartbeat, runnerSteps };
}
