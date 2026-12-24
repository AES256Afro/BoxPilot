/**
 * The command-line tools' rows: each global npm package, Composer and each pipx tool, beside its
 * newest release (tool-releases.mjs), with the state it is in and the operation that would move it.
 */
import { judgeUbuntu, judgeVersion } from "./update-state.mjs";
import { pypiNamePattern, npmNamePattern } from "./tool-releases.mjs";
import { comparePython, compareSemver, majorOf, nodeFits, pythonFits, stepBetween } from "./tool-versions.mjs";

const npmKey = (name) => `npm:${name}`;
/** PyPI takes `Foo_Bar`, `foo.bar` and `foo-bar` for the same project. */
const pypiKey = (name) => `pypi:${String(name).toLowerCase().replace(/[-_.]+/g, "-")}`;
const sourceOf = (entry) => ({ readAt: entry?.readAt ?? null, error: entry?.error ?? null });

/** Every Node.js folder with global packages: BoxPilot's own and the lines beside it. */
const nodesOf = (report) => [
  { target: "boxpilot", ...report.node.boxpilot },
  ...report.node.beside.map((entry) => ({ target: String(entry.line), ...entry })),
].filter((entry) => entry.version && (entry.target !== "boxpilot" || entry.managed));

/** What to ask the registries about. */
export function toolNames({ report, tools }) {
  const npm = nodesOf(report).flatMap((node) => ["npm", ...node.globals.map((entry) => entry.name)]).filter((name) => npmNamePattern.test(name)).map(npmKey);
  const pypi = (tools?.pipx?.owners ?? []).flatMap((entry) => entry.tools).filter((tool) => tool.fromPypi && pypiNamePattern.test(tool.name)).map((tool) => pypiKey(tool.name));
  return ["composer", ...new Set([...npm, ...pypi])];
}

function npmRow(node, { name, version }, releases, now) {
  const known = releases?.[npmKey(name)];
  const value = known?.value ?? null;
  const own = majorOf(version);
  const base = { id: `npm:${node.target}:${name}`, kind: "npm", name, target: node.target, owner: null, where: `Node.js ${node.line}`, installed: version, page: `https://www.npmjs.com/package/${name}?activeTab=versions`, action: null, major: null, note: null };
  const operation = (to) => ({ operationId: "runtime.npm.update", parameters: { target: node.target, name, version: to } });
  const latestMajor = majorOf(value?.latest);
  const nextMajor = own !== null && latestMajor !== null && latestMajor > own ? { version: value.latest, node: value.node } : null;
  const inLine = nextMajor ? value.lines?.[own] ?? null : value ? { version: value.latest, node: value.node } : null;
  const newer = (entry) => Boolean(entry) && compareSemver(version, entry.version) === -1;
  const fits = (entry) => nodeFits(entry.node, node.version) !== false;
  // npm comes with its Node.js, and BoxPilot's own update builds with it: it moves within its major.
  const major = name === "npm" ? null : nextMajor;
  const note = name === "npm" && nextMajor ? `npm ${nextMajor.version} is out; npm keeps to the major that came with its Node.js` : null;
  if (newer(inLine) && fits(inLine)) return { ...base, note, newest: inLine.version, seenAt: known.seen?.[inLine.version] ?? null, state: "behind", reason: null, step: stepBetween(version, inLine.version), action: operation(inLine.version), major: major && fits(major) ? { version: major.version, action: operation(major.version) } : null };
  if (major && fits(major)) return { ...base, newest: major.version, state: "behind", reason: null, step: "major", action: operation(major.version) };
  const unfit = newer(inLine) ? inLine : major;
  if (unfit) return { ...base, note, newest: unfit.version, state: "held", reason: `${unfit.version} needs Node.js ${unfit.node}`, step: stepBetween(version, unfit.version) };
  return { ...base, note, newest: inLine?.version ?? (value ? version : null), step: null, ...judgeVersion({ installed: version, newest: inLine?.version ?? (nextMajor ? version : null), compare: compareSemver, source: sourceOf(known), now, sourceName: "npmjs.com" }) };
}

function pipxRow(owner, tool, releases, now) {
  const known = releases?.[pypiKey(tool.name)];
  const newest = known?.value?.latest ?? null;
  const judged = judgeVersion({ installed: tool.version, newest, compare: comparePython, source: sourceOf(known), now, sourceName: "PyPI" });
  const fits = pythonFits(known?.value?.python, tool.python) !== false;
  const behind = judged.state === "behind";
  const held = behind && (tool.pinned || !fits);
  return {
    id: `pipx:${owner ?? ""}:${tool.venv}`, kind: "pipx", name: tool.venv, target: null, owner, where: owner ? `pipx, for ${owner}` : "pipx, for everyone", installed: tool.version, newest,
    page: `https://pypi.org/project/${tool.name}/#history`, major: null, note: null, step: behind ? stepBetween(tool.version, newest) : null,
    seenAt: known?.seen?.[newest] ?? null, state: held ? "held" : judged.state, reason: held ? (tool.pinned ? "It is pinned in pipx" : `${newest} needs Python ${known.value.python}, and it runs on ${tool.python}`) : judged.reason,
    action: behind && !held ? { operationId: "runtime.pipx.update", parameters: { ...(owner ? { owner } : {}), name: tool.venv, version: newest } } : null,
  };
}

function composerRow({ report, tools, releases, now }) {
  const { own, ubuntu } = tools.composer;
  const known = releases?.composer;
  const base = { id: "composer", kind: "composer", name: "Composer", target: null, owner: null, major: null, note: null, page: "https://github.com/composer/composer/releases" };
  if (own) {
    const newest = known?.value?.latest ?? null;
    const judged = judgeVersion({ installed: own.version, newest, compare: compareSemver, source: sourceOf(known), now, sourceName: "getcomposer.org" });
    const php = report.php.lines.find((entry) => entry.inUse)?.upstream ?? null;
    const tooOld = Boolean(php && known?.value?.php) && compareSemver(php, known.value.php) === -1;
    const held = own.problem ?? (judged.state === "behind" && tooOld ? `${newest} needs PHP ${known.value.php}, and this server has ${php}` : null);
    return {
      ...base, where: own.problem ? own.path : "from getcomposer.org", installed: own.version, newest, state: held ? "held" : judged.state, reason: held ?? judged.reason, step: judged.state === "behind" ? stepBetween(own.version, newest) : null,
      action: judged.state === "behind" && !held ? { operationId: "runtime.composer.install", parameters: { version: newest } } : null, remove: own.problem ? null : { operationId: "runtime.composer.remove", parameters: {} },
    };
  }
  if (!ubuntu.version) return null;
  const waiting = report.packages.some((item) => item.name === "composer");
  return {
    ...base, where: "Ubuntu package", installed: ubuntu.version, newest: ubuntu.candidate, step: waiting ? stepBetween(ubuntu.upstream, String(ubuntu.candidate ?? "")) : null, page: "https://launchpad.net/ubuntu/+source/composer/+changelog",
    ...judgeUbuntu({ waiting, listsReadAt: report.listsReadAt, problem: report.problems[0]?.message ?? null, now }),
    action: waiting ? { operationId: "apt.upgrade", parameters: { packages: ["composer"] } } : null,
    note: known?.value?.latest && compareSemver(ubuntu.upstream, known.value.latest) === -1 ? `getcomposer.org is at ${known.value.latest}` : null,
  };
}

/**
 * Pure. `people: false` leaves out what is in people's homes, for someone who may not read those.
 * @param {{ report: any, tools: any, releases: any, now: Date, people?: boolean }} parts
 */
export function describeTools({ report, tools, releases, now, people = true }) {
  const read = tools && !tools.error ? tools : { composer: { own: null, ubuntu: { version: null } }, pipx: { ubuntu: { version: null }, owners: [] }, problems: [] };
  const rows = []; const unwatched = []; const offers = [];
  const missing = (key) => releases?.[key]?.missing === true && !releases[key].value;
  for (const node of nodesOf(report)) {
    for (const entry of [...(node.npm ? [{ name: "npm", version: node.npm }] : []), ...node.globals]) {
      if (missing(npmKey(entry.name)) || !npmNamePattern.test(entry.name)) unwatched.push({ id: `npm:${node.target}:${entry.name}`, name: entry.name, why: "npmjs.com does not have it" });
      else rows.push(npmRow(node, entry, releases, now));
    }
  }
  const composer = composerRow({ report, tools: read, releases, now });
  if (composer) rows.push(composer);
  for (const { owner, tools: own } of read.pipx.owners) {
    if (owner && !people) continue;
    for (const tool of own) {
      if (!tool.fromPypi || missing(pypiKey(tool.name))) unwatched.push({ id: `pipx:${owner ?? ""}:${tool.venv}`, name: tool.venv, why: tool.fromPypi ? "PyPI does not have it" : tool.version ? "it was not installed from PyPI" : "pipx has no record of it" });
      else rows.push(pipxRow(owner, tool, releases, now));
    }
  }
  if (tools && !tools.error) {
    const newest = releases?.composer?.value?.latest ?? null;
    if (!composer && newest && report.php.lines.length) offers.push({ id: "composer", kind: "composer", name: "Composer", newest, action: { operationId: "runtime.composer.install", parameters: { version: newest } } });
    if (!read.pipx.ubuntu.version && read.pipx.ubuntu.candidate) offers.push({ id: "pipx", kind: "pipx", name: "pipx", newest: read.pipx.ubuntu.candidate, action: { operationId: "apt.install", parameters: { packages: ["pipx"] } } });
  }
  const failed = Object.entries(releases ?? {}).filter(([id, entry]) => entry?.error && !entry.missing && toolNames({ report, tools: read }).includes(id));
  return {
    rows, unwatched, offers, counts: Object.fromEntries(["current", "behind", "held", "unknown"].map((state) => [state, rows.filter((row) => row.state === state).length])), error: tools?.error ?? null, problems: people ? read.problems : read.problems.filter((problem) => !problem.owner),
    failed: failed.length, readAt: Object.values(releases ?? {}).map((entry) => entry?.readAt).filter(Boolean).sort()[0] ?? null,
  };
}
