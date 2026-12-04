#!/usr/bin/env node
/**
 * The adapter's gate (M70, docs/TRAINING.md §4): the bench files of the base model and of the
 * candidate, at least three runs of each set a side, compared by server/agents/training-gate.mjs.
 *
 *   boxpilot-agents-gate.mjs --base base-1.json base-2.json base-3.json --candidate adapter-1.json adapter-2.json adapter-3.json
 *
 * Exit 0: it ships. Exit 1: it does not, with the reasons. Exit 2: the files could not be read.
 */
import { readFile } from "node:fs/promises";
import { describeVerdict, gateVerdict } from "../server/agents/training-gate.mjs";

const argv = process.argv.slice(2);
const filesAfter = (flag) => {
  const start = argv.indexOf(flag);
  if (start < 0) return [];
  const rest = argv.slice(start + 1);
  const end = rest.findIndex((entry) => entry.startsWith("--"));
  return end < 0 ? rest : rest.slice(0, end);
};

try {
  const basePaths = filesAfter("--base");
  const candidatePaths = filesAfter("--candidate");
  if (!basePaths.length || !candidatePaths.length) throw new Error("usage: boxpilot-agents-gate.mjs --base FILE... --candidate FILE...");
  const read = (paths) => Promise.all(paths.map(async (path) => JSON.parse(await readFile(path, "utf8"))));
  const verdict = gateVerdict({ base: await read(basePaths), candidate: await read(candidatePaths) });
  process.stdout.write(`${describeVerdict(verdict)}\n`);
  process.exitCode = verdict.ships ? 0 : 1;
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 2;
}
