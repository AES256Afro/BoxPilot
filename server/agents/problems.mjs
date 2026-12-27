/**
 * What a text says is wrong, and with what (audit 2026-12-27): "Container bp-x is unhealthy" is
 * x, unhealthy. Two texts about the same thing are found by that, not by their words, which a small
 * model writes anew at every run: 44 notices in a month told the owner of the same three problems.
 * A notice is held to what was told already (notices.mjs), and a card to the alerts it is about
 * (card-closing.mjs). Text work only, no model.
 */
import { entitiesIn } from "../../packages/harness/src/index.mjs";

/** Each kind of problem and the words that say it. `problem` is only for a sentence no other kind fits. */
const kinds = {
  stopped: /\b(?:not running|stopped|is down|went down|offline|exited|unreachable|(?:does|is|did) not answer(?:ing)?|container (?:is )?not found)\b/gi,
  unhealthy: /\bunhealthy\b|\bhealth ?checks? (?:\w+ )?fail\w*|\bcrash\w*|\bkeeps? restarting\b/gi,
  drive: /\bSMART\b|\bmedia errors?\b|(?<=(?:\b(?:drive|disk)\b|\/dev\/\w+|\bsd[a-z]\d?\b)[^.;,]{0,40})\b(?:fail\w*|critical|dying)\b|\bfailing (?:USB )?(?:drive|disk)\b|\bbad sectors?\b/gi,
  full: /\b(?:almost |nearly )?full\b|\bout of (?:disk )?space\b|\blow (?:on )?(?:disk )?space\b|\bspace is low\b/gi,
  detached: /\blost its drive\b|\bdisconnected\b|\bnot mounted\b|\bread-only\b|\bdetached\b/gi,
  backup: /\b(?:no|without|missing|failed|never|untested|not)\b[^.;,]{0,40}\bback(?:ed)?[- ]?ups?\b|\bback(?:ed)?[- ]?ups?\b[^.;,]{0,40}\b(?:fail\w*|stopped|missing|old|overdue|cannot run|not run)\b|\bdata\b[^.;]{0,40}\bat risk\b/gi,
  update: /\bupdates?\b[^.;]{0,30}\b(?:available|ready|waiting|out)\b|\bis out\b|\bout of date\b|\bnew version\b/gi,
  load: /\b(?:cpu|processor|memory|swap|load|core)\b[^.;,]{0,40}(?:\bhigh\b|\bexhausted\b|\d+(?:\.\d+)? ?%)|\d+(?:\.\d+)? ?% of (?:a|one) (?:core|processor)|\bover-core\b|\bout of memory\b/gi,
  security: /\b(?:failed (?:sign-?ins?|logins?)|attack\w*|exposed|vulnerab\w*|CVE-\d+|intrusion|brute[- ]force|expire[sd]?|expir(?:y|ing))\b/gi,
  power: /\bpower (?:loss|outage|failure)\b|\blost power\b|\bunexpected(?:ly)? re(?:start\w*|boot\w*)\b/gi,
  stale: /\b(?:overdue|older than)\b/gi,
};
const anyProblem = /\b(?:errors?|fail(?:s|ed|ing|ures?)?|critical|problems?|broken|faults?)\b/gi;
// "No errors", "0 failed jobs": what is said not to be wrong.
const denied = /\b(?:no|0|zero|without(?: any)?|none|not(?: an?)?)\s+(?:[\w-]+\s+){0,2}(?:errors?|problems?|issues?|alerts?|failures?|faults?|failed(?:\s+\w+)?)\b/gi;
const containerName = /(?<![\w/.-])bp-([a-z0-9][a-z0-9-]*)/gi;
const unitName = /(?<![\w/-])([\w@.-]+\.(?:service|timer|mount|socket))\b/gi;
const figure = /(\d+(?:[.,]\d+)?)\s?(%|(?:media |failed |bad )?(?:errors?|sectors?|restarts?|attempts?|logins?|sign-?ins?|failures?|jobs?))/gi;

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A thing's one name: an app by its id, a partition by its drive, a service without its suffix. */
function subjectName(key) {
  const name = String(key).trim().toLowerCase().replace(/(?<=.)[./]+$/, "");
  if (name.startsWith("/dev/")) return name.replace(/^(\/dev\/(?:sd|vd|xvd)[a-z]+)\d+$/, "$1").replace(/^(\/dev\/(?:nvme\d+n\d+|mmcblk\d+))p\d+$/, "$1");
  return name.replace(/^bp-(?=.)/, "").replace(/\.service$/, "");
}

/** Where each thing is named in a sentence: drives, paths, containers, services, and `names` (app ids). */
function subjectsIn(sentence, names) {
  const found = [];
  const add = (key, at) => { if (at >= 0) found.push({ name: subjectName(key), at }); };
  for (const entity of entitiesIn(sentence)) add(entity.key, entity.key === "/" ? sentence.search(/\broot\b|\/(?=\W|$)/i) : sentence.toLowerCase().indexOf(entity.label.toLowerCase()));
  for (const match of sentence.matchAll(containerName)) add(match[1], match.index);
  for (const match of sentence.matchAll(unitName)) add(match[1], match.index);
  for (const id of names) {
    // "Pi-hole", "pi hole" and "pihole" are the app pi-hole.
    const match = new RegExp(`(?<![\\w/.-])${String(id).split(/[-_]/).map(escaped).join("[-\\s_]?")}(?![\\w-])`, "i").exec(sentence);
    if (match) add(id, match.index);
  }
  return found;
}

/** How far a named thing is from what is said to be wrong; one named after it counts double, as a sentence names the thing first. */
const distance = (named, said) => (named <= said ? said - named : 2 * (named - said));

/** @typedef {{ subject: string, kind: string, figures: Record<string, number> }} Problem `figures`: the counts and percentages said beside it. */

/**
 * The problems a text names. A sentence that names nothing is about what the one before it named;
 * a problem with no name anywhere is the server's ("server").
 * @param {string} text
 * @param {{ names?: string[], about?: string | null }} [options] `names`: the installed apps' ids; `about`: what the text is about when it names nothing.
 * @returns {Problem[]}
 */
export function problemsIn(text, { names = [], about = null } = {}) {
  /** @type {Map<string, Problem>} */
  const problems = new Map();
  let last = about ? [{ name: subjectName(about), at: 0 }] : [];
  for (const raw of String(text ?? "").split(/(?<=[.!?;])\s+|\n+|\s+(?=\d[.)]\s)/)) {
    const sentence = raw.replace(denied, " ");
    const subjects = subjectsIn(sentence, names);
    if (subjects.length) last = subjects;
    const said = Object.entries(kinds).flatMap(([kind, pattern]) => [...sentence.matchAll(pattern)].map((match) => ({ kind, at: match.index }))).sort((left, right) => left.at - right.at);
    if (!said.length) said.push(...[...sentence.matchAll(anyProblem)].slice(0, 1).map((match) => ({ kind: "problem", at: match.index })));
    if (!said.length) continue;
    const figures = Object.fromEntries([...sentence.matchAll(figure)].map((match) => [match[2].toLowerCase().replace(/s$/, ""), Number(match[1].replace(",", "."))]));
    for (const { kind, at } of said) {
      // Each problem is the nearest named thing's: "sda is failing, x is unhealthy" is two, not four.
      // A drive's failing is the drive's, though the sentence names the folder it holds nearer by.
      const drives = kind === "drive" ? last.filter((entry) => entry.name.startsWith("/dev/")) : [];
      const nearest = kind === "power" ? null : [...(drives.length ? drives : last)].sort((left, right) => distance(left.at, at) - distance(right.at, at))[0];
      const subject = nearest?.name ?? "server";
      // Whatever is wrong with a drive is the drive failing, however it is put.
      const sort = kind === "problem" && subject.startsWith("/dev/") ? "drive" : kind;
      const key = `${subject}\u0000${sort}`;
      problems.set(key, { subject, kind: sort, figures: { ...problems.get(key)?.figures, ...figures } });
    }
  }
  return [...problems.values()];
}

/**
 * The problems BoxPilot's own live alerts are about, by the alert's key. The agents' own notices,
 * which the same ledger may hold, are not alerts of a condition, and one about somebody's own
 * automation is for that person to read (`actorId`).
 * @param {Record<string, any>} ledger the `healthAlertsState` setting
 * @param {{ names?: string[] }} [options]
 */
export function alertProblems(ledger, { names = [] } = {}) {
  return Object.entries(ledger ?? {}).filter(([key, entry]) => !key.startsWith("agent.") && entry?.actorId === undefined).map(([key, entry]) => {
    const about = key.includes(":") ? key.slice(key.indexOf(":") + 1) : null;
    return { key, title: String(entry?.title ?? key), told: entry?.notified !== false, since: entry?.since ?? null, problems: problemsIn(entry?.title ?? "", { names, about }) };
  });
}

export const sameProblem = (left, right) => left.subject === right.subject && left.kind === right.kind;
