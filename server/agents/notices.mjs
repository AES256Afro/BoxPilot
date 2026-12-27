/**
 * What an agent may tell the owner (audit 2026-12-27). Of 50 notices in a month, 44 repeated a
 * problem the owner had been told of, by another agent or by BoxPilot's own alert, and two said
 * that all was well. A notice is sent when it says something new: a problem not told of within
 * `noticeRepeatMs`, or one whose figures have moved. It is held to what its own run read, once:
 * a notice asked for again after that goes out with a line that says so, so a true one is never lost.
 *
 * Part of the agents service (service.mjs), which hands it what it uses.
 */
import { verifyAnswer } from "../../packages/harness/src/index.mjs";
import { clip } from "./common.mjs";
import { alertProblems, problemsIn, sameProblem } from "./problems.mjs";

/** What the owner was told, by any agent: { at, agentId, title, words, problems }, newest last. */
const toldKey = "agentsNoticesTold";
const toldKept = 60;

const routineWords = /\b(?:all (?:is )?(?:well|good|clear|fine|healthy|ok)|no (?:issues?|problems?|errors?|faults?|action|changes?|alerts?)|nothing (?:to|new|needs|wrong|is)|everything (?:is|looks|runs)|(?:check|status|report|summary|review) (?:is )?(?:complete|done|ok|finished)|healthy|fine|fresh|normal(?:ly)?|as expected)\b/i;
const onPurpose = /\b(?:on purpose|intentional(?:ly)?|not (?:a )?faults?|no action (?:is )?needed)\b/i;

const wordsOf = (text) => [...new Set(String(text ?? "").toLowerCase().match(/[a-z][a-z-]{3,}/g) ?? [])].slice(0, 60);
const overlap = (left, right) => (left.length && right.length ? left.filter((word) => right.includes(word)).length / Math.min(left.length, right.length) : 0);

/** Whether a figure moved enough to be news: a percentage by ten points, a count by half of what it was. */
function moved(now, before) {
  return Object.entries(now).some(([unit, value]) => {
    const earlier = before[unit];
    if (!Number.isFinite(earlier)) return false;
    return unit === "%" ? Math.abs(value - earlier) >= 10 : Math.abs(value - earlier) >= Math.max(1, earlier / 2);
  });
}

/**
 * @param {{
 *   state: any, now: BoxPilot.Agents.Now, limits: { noticeRepeatMs: number },
 *   installedApps: () => Promise<string[]>,
 *   readsOf: (runId: string) => Array<{ id: string, title: string, text: string }>,
 *   doubted: (runId: string) => boolean,
 * }} deps `readsOf`: the tool outputs a run read; `doubted`: whether its notice was held back once already.
 */
export function createAgentNotices({ state, now, limits, installedApps, readsOf, doubted }) {
  const toldLately = () => (state.getSetting?.(toldKey, []) ?? []).filter((entry) => now().getTime() - Date.parse(entry?.at) < limits.noticeRepeatMs);

  /** The notice that already told the owner of `problem`, or null. A problem with no name of its own is the same one only in much the same words. */
  function toldOf(problem, words, told) {
    const loose = problem.kind === "problem" || problem.subject === "server";
    for (const entry of [...told].reverse()) {
      const held = (entry.problems ?? []).find((earlier) => sameProblem(earlier, problem));
      if (held && !moved(problem.figures, held.figures ?? {}) && (!loose || overlap(words, entry.words ?? []) >= 0.5)) return entry;
    }
    return null;
  }

  /**
   * Why this notice is not sent now, in words for the model, or null; and `unsure` when it is sent
   * although part of it does not match what the run read.
   * @param {any} run @param {{ title: string, message: string }} notice
   * @returns {Promise<{ refusal: string | null, mismatch?: boolean, unsure?: boolean }>}
   */
  async function weigh(run, notice) {
    const names = await installedApps().catch(() => []);
    const text = `${notice.title}. ${notice.message}`;
    const problems = problemsOf(notice, names);
    const stoppedOnly = problems.every((problem) => problem.kind === "stopped");
    if ((!problems.length && routineWords.test(text)) || (stoppedOnly && onPurpose.test(text))) {
      return { refusal: "Not sent: this says that nothing is wrong. The owner is told only of what needs them; put it in your answer." };
    }
    const reads = readsOf(run.id);
    if (!reads.length && ["schedule", "event"].includes(run.kind)) return { refusal: "Not sent: this run has read nothing yet. Read the live facts with a tool first." };
    const repeated = repeatOf(problems, notice, names);
    if (repeated) return { refusal: repeated };
    if (!reads.length) return { refusal: null };
    const sources = [...reads, { id: "asked", title: "What started the run", text: [run.trigger?.title, run.question].filter(Boolean).join("\n") }];
    const { issues } = verifyAnswer(text, sources);
    if (!issues.length) return { refusal: null };
    if (doubted(run.id)) return { refusal: null, unsure: true };
    return { refusal: `Not sent yet: part of it does not match what this run read. ${issues.slice(0, 3).map((issue) => `"${clip(issue.claim, 100)}": ${issue.detail}`).join(". ")}. Correct it and send it again.`, mismatch: true };
  }

  /** The message says the problems and its title sums them up; the title is read only when the message names none. */
  function problemsOf(notice, names) {
    const inMessage = problemsIn(notice.message, { names });
    return inMessage.length ? inMessage : problemsIn(notice.title, { names });
  }

  function repeatOf(problems, notice, names) {
    const told = toldLately();
    const words = wordsOf(`${notice.title} ${notice.message}`);
    if (!problems.length) {
      const same = [...told].reverse().find((entry) => overlap(words, entry.words ?? []) >= 0.7);
      return same ? alreadyTold(same) : null;
    }
    // Only an alert that reached the owner has told them anything.
    const alerts = alertProblems(state.getSetting?.("healthAlertsState", {}), { names }).filter((alert) => alert.told);
    let earlier = null;
    let alert = null;
    for (const problem of problems) {
      const before = toldOf(problem, words, told);
      const live = before ? null : alerts.find((entry) => entry.problems.some((held) => sameProblem(held, problem)));
      if (!before && !live) return null;
      earlier ??= before;
      alert ??= live;
    }
    return earlier ? alreadyTold(earlier) : `Not sent: BoxPilot has told the owner of this itself ("${clip(alert.title, 100)}"), and that alert still stands. Say in your answer what you found out about it.`;
  }

  const alreadyTold = (entry) => `Not sent: the owner was told of this on ${String(entry.at).slice(0, 10)} ("${clip(entry.title, 80)}"). It is told again after ${Math.round(limits.noticeRepeatMs / 86_400_000)} days, or when its figures change. Say in your answer what has changed since.`;

  /** Keep what the owner was just told, for the next agent that wants to say it. */
  async function noteTold(agentId, notice) {
    const names = await installedApps().catch(() => []);
    const entry = { at: now().toISOString(), agentId, title: clip(notice.title, 80), words: wordsOf(`${notice.title} ${notice.message}`), problems: problemsOf(notice, names) };
    state.setSetting?.(toldKey, [...toldLately(), entry].slice(-toldKept), { updatedBy: null });
  }

  return { weigh, noteTold };
}
