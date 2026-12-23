/**
 * Version numbers of the command-line tools: npm's (semver), PyPI's (PEP 440) and the ranges both
 * use to say which Node.js or Python a release needs. A version or range that is not understood
 * answers null, which callers show as "could not be compared", never as equal.
 */
import { compareVersions } from "./release-updates.mjs";

const semver = /^(\d{1,9})\.(\d{1,9})\.(\d{1,9})(-[0-9A-Za-z.-]{1,60})?(?:\+[0-9A-Za-z.-]{1,60})?$/;
/** A released npm version with no prerelease: the only kind BoxPilot installs. */
export const plainVersionPattern = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;

const numbersOf = (version) => String(version ?? "").match(/^\d+(?:\.\d+)*/)?.[0].split(".").map(Number) ?? null;
const compareNumbers = (left, right) => {
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const [one, two] = [left[index] ?? 0, right[index] ?? 0];
    if (one !== two) return one < two ? -1 : 1;
  }
  return 0;
};

export function compareSemver(left, right) {
  if (!semver.test(String(left ?? "")) || !semver.test(String(right ?? ""))) return null;
  return compareVersions(String(left).replace(/\+.*$/, ""), String(right).replace(/\+.*$/, ""));
}
export const majorOf = (version) => (semver.test(String(version ?? "")) ? Number(String(version).split(".")[0]) : null);

const pythonRelease = /^(?:0!)?(\d{1,9}(?:\.\d{1,9}){0,5})(?:\.post(\d{1,9}))?$/;
/** Finished releases only: a pre-release (1.0rc1) or a local build answers null. */
export function comparePython(left, right) {
  const [one, two] = [left, right].map((value) => String(value ?? "").match(pythonRelease));
  if (!one || !two) return null;
  return compareNumbers(one[1].split(".").map(Number), two[1].split(".").map(Number)) || Math.sign(Number(one[2] ?? -1) - Number(two[2] ?? -1));
}

/** How big a step is: what may move by itself and what a person should look at. A 0.x release may break in its second number. */
export function stepBetween(installed, newest) {
  const [from, to] = [numbersOf(installed), numbersOf(newest)];
  if (!from || !to) return null;
  if (from[0] !== to[0]) return "major";
  if ((from[1] ?? 0) !== (to[1] ?? 0)) return from[0] === 0 ? "major" : "minor";
  return "patch";
}

const wild = (part) => part === undefined || /^[xX*]$/.test(part);
/** One npm comparator as a half-open interval of [major, minor, patch]. */
function interval(token) {
  const match = token.match(/^(>=|<=|>|<|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  const [, sign = "=", first, second, third] = match;
  if (wild(first)) return { from: [0, 0, 0], to: null };
  const [major, minor, patch] = [Number(first), wild(second) ? null : Number(second), wild(second) || wild(third) ? null : Number(third)];
  const start = [major, minor ?? 0, patch ?? 0];
  const after = minor === null ? [major + 1, 0, 0] : patch === null ? [major, minor + 1, 0] : [major, minor, patch + 1];
  if (sign === ">=") return { from: start, to: null };
  if (sign === ">") return { from: after, to: null };
  if (sign === "<") return { from: [0, 0, 0], to: start };
  if (sign === "<=") return { from: [0, 0, 0], to: after };
  if (sign === "~") return { from: start, to: minor === null ? [major + 1, 0, 0] : [major, minor + 1, 0] };
  if (sign === "^") return { from: start, to: major > 0 || minor === null ? [major + 1, 0, 0] : minor > 0 || patch === null ? [0, minor + 1, 0] : [0, 0, patch + 1] };
  return { from: start, to: after };
}

/** Whether a Node.js version is inside an npm `engines.node` range: true, false, or null when the range is not understood. */
export function nodeFits(range, version) {
  const own = numbersOf(version);
  if (!own) return null;
  const text = String(range ?? "").trim();
  if (!text) return true;
  let fits = false;
  for (const alternative of text.split("||")) {
    const joined = alternative.trim().replace(/(\S+)\s+-\s+(\S+)/, ">=$1 <=$2").replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
    const intervals = (joined || "*").split(/\s+/).map(interval);
    if (intervals.some((entry) => entry === null)) return null;
    if (intervals.every(({ from, to }) => compareNumbers(own, from) >= 0 && (to === null || compareNumbers(own, to) < 0))) fits = true;
  }
  return fits;
}

/** The same for a Python `requires_python`, such as `>=3.10,<4,!=3.11.*`. */
export function pythonFits(spec, version) {
  const own = numbersOf(String(version ?? "").replace(/^Python\s+/i, ""));
  if (!own) return null;
  for (const part of String(spec ?? "").split(",").map((entry) => entry.trim()).filter(Boolean)) {
    const match = part.match(/^(~=|==|!=|<=|>=|<|>)\s*(\d+(?:\.\d+)*)(\.\*)?$/);
    if (!match) return null;
    const [, sign, number, any] = match;
    const wanted = number.split(".").map(Number);
    const order = compareNumbers(own, wanted);
    const inside = compareNumbers(own.slice(0, wanted.length), wanted) === 0;
    const holds = { ">=": order >= 0, "<=": order <= 0, ">": order > 0, "<": order < 0, "==": any ? inside : order === 0, "!=": any ? !inside : order !== 0, "~=": order >= 0 && compareNumbers(own.slice(0, wanted.length - 1), wanted.slice(0, -1)) === 0 }[sign];
    if (!holds) return false;
  }
  return true;
}
