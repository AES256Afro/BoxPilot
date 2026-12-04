/**
 * Training data that can be trusted (M70). Three things the M46 export lacked:
 *
 * - The evaluation's own questions stay out of the book. An example kept from an evaluation run, or
 *   whose request is an evaluation question in other words, would teach the adapter the answers it
 *   is then graded on, and the gate would pass a model that had learned the test, not the job.
 * - A held-out split. Each request lands on one side by a hash of its words, so the same request is
 *   on the same side in every export, and a record the adapter trained on is never the one used to
 *   check it.
 * - Size targets: how many records each side has against what a run is worth training on, said
 *   before the GPU hours are spent.
 */
import { createHash } from "node:crypto";
import { wordOverlap } from "../../packages/harness/src/index.mjs";
import { evalSets } from "./bench-sets.mjs";

/** The share of requests held out to check the adapter on. */
export const heldOutShare = 0.2;

/**
 * What a training run is worth starting with. Below these, a run teaches the planner the few
 * requests it saw rather than the shape of a plan (docs/TRAINING.md §1).
 */
export const sizeTargets = Object.freeze({ train: 200, heldOut: 40, perTool: 10 });

const plainWords = (text) => String(text ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();

/** Every question the real-model bench asks, built in and boundary. */
export const benchQuestions = Object.freeze(Object.values(evalSets).flat().map((entry) => entry.question));

/**
 * Whether `request` is one of `questions`: the same words, or most of them. A request of fewer than
 * three words is matched only exactly, since two short requests share most of their words by chance.
 */
export function isEvaluationRequest(request, questions, { minOverlap = 0.8 } = {}) {
  const words = plainWords(request);
  if (!words) return false;
  const short = words.split(" ").length < 3;
  return questions.some((question) => {
    const other = plainWords(question);
    if (!other) return false;
    if (other === words) return true;
    return !short && other.split(" ").length >= 3 && wordOverlap(words, other) >= minOverlap;
  });
}

/** Which side a request lands on: "heldOut" for about `share` of requests, "train" for the rest, the same every time. */
export function splitOf(request, share = heldOutShare) {
  const digest = createHash("sha256").update(plainWords(request)).digest();
  return digest.readUInt32BE(0) / 0x1_0000_0000 < share ? "heldOut" : "train";
}

/**
 * The records on each side and how they stand against the targets. `records` carry `meta.split`
 * and `meta.tools`; `excluded` is how many were left out as evaluation questions. `short` says, in
 * words, each target not met.
 */
export function bookReport(records, { excluded = 0, targets = sizeTargets } = {}) {
  const train = records.filter((record) => record.meta?.split === "train");
  const heldOut = records.filter((record) => record.meta?.split === "heldOut");
  const perTool = {};
  for (const record of train) for (const tool of new Set(record.meta?.tools ?? [])) perTool[tool] = (perTool[tool] ?? 0) + 1;
  const short = [];
  if (train.length < targets.train) short.push(`${train.length} records to train on, of the ${targets.train} a run is worth starting with`);
  if (heldOut.length < targets.heldOut) short.push(`${heldOut.length} held out to check it on, of ${targets.heldOut}`);
  for (const [tool, count] of Object.entries(perTool).sort(([a], [b]) => a.localeCompare(b))) {
    if (count < targets.perTool) short.push(`${tool} is in ${count} plans, of ${targets.perTool}`);
  }
  return { train: train.length, heldOut: heldOut.length, excluded, perTool, short, ready: short.length === 0 };
}

/** The report as lines for a person. */
export function describeReport(report) {
  return [
    `${report.train} to train on, ${report.heldOut} held out, ${report.excluded} left out as evaluation questions`,
    ...(report.ready ? ["Every size target is met."] : report.short.map((line) => `Short: ${line}`)),
  ].join("\n");
}
