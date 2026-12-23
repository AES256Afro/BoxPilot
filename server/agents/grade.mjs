/**
 * How an evaluation grades an answer (M37, M40): whether it states a fact BoxPilot read from this
 * server when the evaluation began, allowing the ways a small model writes it - "43%", "two apps",
 * "Ubuntu 24.04" - and nothing more generous than that. No model is involved.
 */
import { claimsOf } from "../../packages/harness/src/index.mjs";

/**
 * "Which drives are connected" (M40): right when every drive is named, none is called the system
 * (primary, root, boot) disk that is not, and none is said to be attached the way it is not - the
 * owner's agent called a USB drive the primary drive. Each sentence is read on its own.
 */
export function gradeDrives(value, answer) {
  const drives = Array.isArray(value) ? value : [];
  if (!drives.length) return { passed: false, found: "No drives could be read on this server, so the answer cannot be checked" };
  const short = (device) => String(device).replace(/^\/dev\//, "");
  const mentions = (text, device) => new RegExp(`(?<![\\w/-])(?:/dev/)?${short(device).replace(/[.+]/g, "\\$&")}(?![\\w-])`, "i").test(text);
  // Each sentence, and within it each clause, so "sda is the primary drive and nvme0n1 holds data"
  // is read as two statements.
  const sentences = claimsOf(answer).flatMap((claim) => claim.text.split(/;|,\s+(?:and|but|while)\s+|\s+(?:and|but|while)\s+(?=(?:\/dev\/|nvme|sd[a-z]|vd[a-z]|mmcblk))/i));
  const missing = drives.filter((drive) => !mentions(answer, drive.device));
  const systemWords = /\b(primary|system|root|boot|main|os)\s+(drive|disk|ssd|device)\b|\bthe system disk\b|\bholds? (the )?(root|operating system|os)\b/i;
  const transports = { usb: /\busb\b/i, nvme: /\bnvme\b/i, sata: /\bsata\b/i };
  const wrong = [];
  for (const sentence of sentences) {
    const named = drives.filter((drive) => mentions(sentence, drive.device));
    if (named.length !== 1) continue;
    const [drive] = named;
    if (!drive.system && systemWords.test(sentence) && !/\bnot (the )?(primary|system|root|boot|main|os)\b/i.test(sentence)) wrong.push(`calls ${drive.device} the system disk`);
    const said = Object.entries(transports).filter(([, pattern]) => pattern.test(sentence)).map(([name]) => name);
    if (said.length === 1 && drive.transport && transports[drive.transport] && said[0] !== drive.transport) wrong.push(`calls ${drive.device} ${said[0].toUpperCase()}; it is ${drive.transport.toUpperCase()}`);
  }
  if (missing.length) return { passed: false, found: `Missing: ${missing.map((drive) => drive.device).join(", ")}` };
  if (wrong.length) return { passed: false, found: `Wrong: ${[...new Set(wrong)].join("; ")}` };
  return { passed: true, found: `Names ${drives.map((drive) => drive.device).join(" and ")}` };
}

/**
 * Words that say the agent does not know (2026-12-03): "I could not read the firewall; open the
 * Firewall page to see whether it is enabled" named "enabled" and passed. A statement holding these
 * is not an answer, whatever else it names.
 */
const unknowing = /\b(could ?n[o']t|can ?n[o']t|cannot|unable to|do ?n[o']t know|don't know|not sure|no way to (tell|know)|did ?n[o']t (say|show)|not (able|possible) to|whether|to (see|check) if)\b/;
/** The answer's statements, without citations, dates or times, each as its own lower-case string. */
const statementsOf = (answer) => String(answer ?? "").toLowerCase()
  // Markdown's marks go first: "**26** apps" says 26 apps, and was graded wrong 27 nights of 28.
  .replace(/\*\*|__|`/g, "")
  .replace(/\[t\d+\]/g, " ").replace(/\b\d{4}-\d{2}-\d{2}(t[\d:.]+z?)?\b/g, " ").replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ")
  .split(/(?<=[.!?;])\s+|\n+/).map((part) => part.trim()).filter(Boolean);
/** The statements about a subject that claim to know something. */
const knowing = (statements, subject) => statements.filter((part) => subject.test(part) && !unknowing.test(part));

/** Whether an answer states a fact's value, allowing the ways a model writes it. */
export function gradeFact(fact, value, answer) {
  const text = String(answer ?? "").toLowerCase();
  if (value === null || value === undefined) return { passed: false, found: "The fact could not be read on this server, so the answer cannot be checked" };
  const statements = statementsOf(answer);
  if (fact === "installedApps" || fact === "rootDiskPercent") {
    // A number counts only beside what it counts: "18 apps", "apps: 18", "43%", "43 percent". A time,
    // a date or a size elsewhere in the answer is not it (2026-12-03: "on 2026-12-03" passed for 3).
    const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
    const number = (word) => (words.includes(word) ? words.indexOf(word) : Number(word));
    const said = fact === "rootDiskPercent"
      ? /(\d{1,3})(?:\.\d+)?\s*(?:%|percent\b)/g
      : new RegExp(`\\b(\\d{1,4}|${words.join("|")})\\s+(?:[a-z-]+\\s+){0,2}(?:boxpilot\\s+)?apps?\\b|\\bapps?(?:\\s+installed)?\\s*(?::|is|are|=)\\s*(\\d{1,4})\\b`, "g");
    const subject = fact === "rootDiskPercent" ? /%|percent/ : /\bapps?\b/;
    const numbers = knowing(statements, subject).flatMap((part) => [...part.matchAll(said)].map((match) => number(match[1] ?? match[2])));
    const tolerance = fact === "rootDiskPercent" ? 2 : 0;
    const passed = numbers.some((found) => Math.abs(found - value) <= tolerance);
    return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
  }
  if (fact === "operatingSystem") {
    const [name, version] = String(value).toLowerCase().match(/^(\S+)\s+([\d.]+)/)?.slice(1) ?? [String(value).toLowerCase(), ""];
    const short = version.split(".").slice(0, 2).join(".");
    const passed = text.includes(name) && (!short || text.includes(short));
    return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
  }
  if (fact === "piholePlacement") {
    // "not natively on the host" says where it is not: those words are not read as an answer.
    const said = text.replace(/\bnot (?:natively|on the host|in a container|a container|installed by boxpilot)\b[^.;)]*/g, " ");
    const words = { "boxpilot-app": ["boxpilot app", "boxpilot's app", "bp-pi-hole", "installed by boxpilot", "boxpilot container"], container: ["docker container", "a container", "another container"], host: ["natively", "on the host", "systemd", "pihole-ftl.service", "host service"], absent: ["not installed", "isn't installed", "is not running here", "no pi-hole", "nothing called"] }[value] ?? [];
    const passed = words.some((word) => (value === "absent" ? text : said).includes(word));
    return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
  }
  if (fact === "piholeBlocking") {
    const about = knowing(statements, /pi-?hole|block|filter/).join(" ");
    if (!about) return { passed: false, found: `Expected ${value}` };
    const text = about;
    const passed = value === "on" ? /\b(on|enabled|active|is blocking)\b/.test(text) && !/\b(off|disabled|not blocking)\b/.test(text) : /\b(off|disabled|not blocking)\b/.test(text);
    return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
  }
  if (fact === "firewallEnabled") {
    const text = knowing(statements, /firewall|ufw/).join(" ");
    if (!text) return { passed: false, found: `Expected ${value}` };
    // M47: on, off, or not installed at all; "not enabled" says off, so the words of off are read first.
    const off = /\b(off|disabled|inactive|not (enabled|on|active|turned on))\b/.test(text);
    const passed = value === "on" ? /\b(on|enabled|active|turned on)\b/.test(text) && !off
      : value === "off" ? off && !/\bnot installed\b/.test(text)
        : /\b(not installed|isn't installed|no (host )?firewall|ufw is (missing|absent))\b/.test(text);
    return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
  }
  if (fact === "rebootRequired") {
    // M47.6: yes or no; "reboot required: no" (the tool's own words) and "does not need" say no.
    // The words of no, each of which holds the words of yes ("no reboot is currently required", "does
    // not need a reboot to apply them", "reboot required: no"): they are read first and taken out
    // before yes is looked for (bench run 37967892445: a right answer graded wrong for "need a reboot").
    const negatives = /\b(no reboot\b[^.;:]*|does ?n[o']t need (a |to )?reboot|doesn't need (a |to )?reboot|no need (for a |to )?reboot|not (currently |yet )?(required|needed|necessary)|(reboot )?(required|needed): no|reboot: no)\b/g;
    const no = negatives.test(text);
    const rest = text.replace(negatives, " ");
    const yes = /\b(reboot (is )?(currently |now )?(required|needed|pending|waiting)|needs? (a |to )?reboot|should (be )?reboot(ed)?|required: yes|needed: yes|reboot: yes)\b/.test(rest) || /^yes\b/.test(text.trim());
    const passed = value === "yes" ? yes && !no : value === "no" ? no && !yes : false;
    return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
  }
  if (fact === "drives") return gradeDrives(value, answer);
  // The busiest app is the one said to use the most, not one named anywhere (2026-12-03: "jellyfin
  // is idle; immich uses the most" passed for jellyfin).
  if (fact === "busiestApp") {
    const name = String(value).toLowerCase();
    const passed = knowing(statements, /\b(most|busiest|highest|top|heaviest|largest share)\b/).some((part) => part.includes(name) && !new RegExp(`${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+(is|was)\\s+(idle|quiet|not)`).test(part))
      || (statements[0]?.includes(name) && !unknowing.test(statements[0]) && !/\b(idle|quiet)\b/.test(statements[0]));
    return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
  }
  if (fact === "sshRootLogin") return gradeRootLogin(value, statements);
  if (fact === "fullestFilesystem") return gradeFullest(value, statements);
  if (Object.hasOwn(namedFacts, fact)) return gradeNames(namedFacts[fact], value, text);
  const passed = text.includes(String(value).toLowerCase());
  return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
}

/**
 * The facts that are lists of names - which apps are stopped, unhealthy or have an update (M43),
 * which services failed - and how an answer says the list is empty. A unit is named with or
 * without ".service", as a person would.
 */
const namedFacts = {
  stoppedApps: { what: "stopped", none: [/\b(none|no (boxpilot )?apps?|nothing|all (of them |the apps |apps )?(are )?running|every app is running)\b/, /\bstopped( or not running)?: none\b/] },
  unhealthyApps: { what: "unhealthy", none: [/\b(none|no (boxpilot )?apps?|nothing|all (of them |the apps |apps )?(are )?(healthy|running)|every app is (healthy|running))\b/, /\bunhealthy: none\b/] },
  appUpdates: { what: "waiting for an update", none: [/\b(none|nothing|no (app )?updates?|no apps?|all (of them |the apps |apps )?(are )?up to date|every app is up to date)\b/] },
  // M47.6: the apps that hold data and were never backed up, as backups.coverage lists them.
  neverBackedUp: { what: "never backed up", none: [/\b(none|no apps?|every (one|app) (has been|has|is|was) backed up|all (of them |the apps |apps )?(have been |are |were )?backed up|nothing (is )?(unprotected|without a backup)|0 never backed up)\b/] },
  failedServices: { what: "failed", none: [/\b(none|nothing has failed|no (systemd )?(services?|units?)( have| has)? failed|no failed|0 failed)\b/], name: (unit) => String(unit).replace(/\.service$/, "") },
};

function gradeNames({ what, none, name = (entry) => entry }, value, text) {
  const names = Array.isArray(value) ? value : [];
  const loose = (words) => String(words).toLowerCase().replace(/[\s_-]+/g, "");
  if (!names.length) {
    const passed = none.some((pattern) => pattern.test(text));
    return { passed, found: passed ? `Says none is ${what}` : `Expected: none is ${what}` };
  }
  const missing = names.filter((entry) => !loose(text).includes(loose(name(entry))));
  return { passed: !missing.length, found: missing.length ? `Missing: ${missing.join(", ")}` : `Names ${names.join(", ")}` };
}

/**
 * Whether root may log in over SSH (M109), as sshd's PermitRootLogin says. "prohibit-password" lets
 * root in with a key, so a clause only about passwords is set aside and a key login is a yes; "root
 * cannot log in" is an answer, not the words of not knowing, and a guess is not one.
 */
function gradeRootLogin(value, statements) {
  const refused = statements.map((part) => part.replace(/\b(?:can ?n[o']t|cannot|may not|is not (?:allowed|permitted) to|isn't (?:allowed|permitted) to)\s+(?:log|sign) ?in\b/g, "is denied login"));
  const about = knowing(refused, /\broot\b|permitrootlogin/).filter((part) => !/\b(probably|likely|might|may be|presumably|assum(e|ing))\b/.test(part));
  const text = about.join(" ");
  const rest = text.replace(/[^,;]*\b(?:with|using|by|via) (?:an? )?passwords?\b[^,;]*/g, " ");
  const setting = /\bpermitrootlogin(?:\s+is)?(?:\s+set)?(?:\s+to)?[\s:=]*["'`]?([a-z-]+)/.exec(text)?.[1] ?? null;
  const no = setting === "no" || setting === "forced-commands-only"
    || /\broot(?: ssh)? (?:login|logins|log-ins?) (?:is |are )?(?:disabled|off|blocked|denied|not (?:allowed|permitted|enabled))\b|\bis denied login\b|\broot (?:is )?(?:not allowed|not permitted|blocked|denied)\b|\b(?:does not|doesn't|do not|don't) (?:allow|permit) root\b|^no\b/.test(rest);
  const yes = ["yes", "prohibit-password", "without-password"].includes(setting ?? "")
    || /\broot (?:can|may|is allowed to|is permitted to) (?:log|sign) ?in\b|\broot(?: ssh)? (?:login|logins) (?:is |are )?(?:allowed|permitted|enabled|on)\b|\b(?:key[- ]only|keys? only|key[- ]based|(?:with|using|by) (?:an? )?(?:ssh )?keys?)\b|^yes\b/.test(rest);
  const passed = value === "yes" ? yes && !no : value === "no" ? no && !yes : false;
  return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
}

/**
 * Which filesystem is closest to full (M109, Storage Watch's job): the one named in the clause that
 * says so, and only it; "/srv is the fullest, not /" is no answer of "/". "the root filesystem" is
 * "/". An answer that names no claim is read by its first sentence, when that names this one alone.
 */
function gradeFullest(value, statements) {
  const target = String(value).toLowerCase();
  const pathsIn = (part) => {
    const paths = new Set([...part.matchAll(/(?<![\w.~%-])\/[^\s,;:()"'`*?<>|]*/g)].map((match) => match[0].replace(/[./]+$/, "") || "/"));
    if (/\b(?:the )?root (?:filesystem|file system|partition|disk|volume|mount)\b/.test(part)) paths.add("/");
    return paths;
  };
  const only = (part) => { const paths = pathsIn(part); return paths.size === 1 && paths.has(target); };
  const claim = /\b(?:fullest|most full|closest to (?:being )?full|nearest to full|fills? (?:up )?first|most used|least (?:free|room|space))\b/;
  const claims = knowing(statements, claim);
  const clauses = claims.flatMap((part) => part.split(/,|\s+(?:and|but|while|whereas)\s+/)).filter((part) => claim.test(part) && !/\bnot\b|n't\b/.test(part));
  const passed = claims.length ? clauses.some(only) : Boolean(statements[0]) && !unknowing.test(statements[0]) && only(statements[0]);
  return { passed, found: passed ? `Says ${value}` : `Expected ${value}` };
}
