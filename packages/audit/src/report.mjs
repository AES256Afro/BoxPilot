/**
 * A run as a report, in two forms. Markdown: what changed since the last run, then every open finding
 * by severity with its fix; the same text is what an agent reads as the suggested fixes, so every
 * value from outside is kept on one line and escaped. HTML: one self-contained page (no request leaves
 * it: no fonts, scripts or images from anywhere) that groups findings with the same problem, shows the
 * trail of pages to open for each fix, and lets the reader tick off what they have done.
 */
import { compareRuns, countBySeverity, findingsOf, headingOf, severities } from "./findings.mjs";

const md = (value) => String(value ?? "").replace(/[\r\n]+/g, " ").replace(/([\\`*_[\]<>|#])/g, "\\$1");
const mdUrl = (url) => String(url).replace(/[<>\s]/g, "");

/** Where a finding is: its subject, and what that belongs to. Tokens that share a name differ by id. */
function whereOf(entry) {
  const name = entry.subject.kind === "api-token" && entry.subject.id ? `${entry.subject.name} [${entry.subject.id.slice(-8)}]` : entry.subject.name;
  return entry.subject.parent ? `${name} (${entry.subject.parent})` : name;
}

function findingLines(entry) {
  const lines = [`- **${entry.severity}** · ${md(entry.source)} · ${md(whereOf(entry))}: ${md(headingOf(entry))}`];
  if (entry.problem) lines.push(`  - Expected: ${md(entry.title)}`);
  if (entry.detail) lines.push(`  - ${md(entry.detail)}`);
  if (entry.fix?.summary) lines.push(`  - Fix: ${md(entry.fix.summary)}`);
  for (const step of entry.fix?.steps ?? []) lines.push(`    - ${md(step)}`);
  if (entry.fix?.link) lines.push(`  - Where: <${mdUrl(entry.fix.link)}>`);
  for (const link of entry.fix?.links ?? []) if (link.url !== entry.fix.link) lines.push(`  - ${md(link.label)}: <${mdUrl(link.url)}>`);
  return lines;
}

/**
 * @param {{ startedAt: string, finishedAt: string, sources: Record<string, any>, results: any[] }} run
 * @param {{ previous?: { results: any[], carried?: { key: string }[] } | null, title?: string }} [options]
 */
export function renderMarkdown(run, { previous = null, title = "Audit report" } = {}) {
  const counts = countBySeverity(run.results);
  const lines = [`# ${md(title)}`, "", `Run ${md(run.startedAt)} to ${md(run.finishedAt)}.`, ""];
  for (const [name, source] of Object.entries(run.sources)) {
    lines.push(`- ${md(name)}: ${source.ok ? `read (${source.requests} requests)` : `not read: ${md(source.message)}`}`);
  }
  lines.push("", `Open findings: ${severities.map((name) => `${counts[name]} ${name}`).join(", ")}.`, "");
  if (previous) {
    const diff = compareRuns(previous.results, run.results, { carried: (previous.carried ?? []).map((entry) => entry.key), run });
    lines.push("## Since the last run", "", `${diff.appeared.length} new, ${diff.fixed.length} fixed, ${diff.open.length} still open, ${diff.unchecked.length} not checked this time.`, "");
    if (diff.appeared.length) lines.push("### New", "", ...diff.appeared.flatMap(findingLines), "");
    if (diff.fixed.length) lines.push("### Fixed", "", ...diff.fixed.map((entry) => `- ${md(whereOf(entry))}: ${md(entry.title)}${entry.problem ? ` (was: ${md(entry.problem)})` : ""}`), "");
  }
  lines.push("## Open findings", "");
  const open = findingsOf(run.results);
  if (!open.length) lines.push("None.");
  for (const entry of open) lines.push(...findingLines(entry));
  const unread = run.results.filter((entry) => entry.status === "unknown" || entry.status === "unavailable");
  if (unread.length) {
    lines.push("", "## Not checked", "");
    for (const entry of unread) lines.push(`- ${md(entry.source)} · ${md(entry.subject.name)}: ${md(entry.title)} (${md(entry.detail)})`);
  }
  return `${lines.join("\n")}\n`;
}

const html = (value) => String(value ?? "").replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
/** Only https addresses reach the page (result() keeps no other), and each is escaped for its attribute. */
const safeUrl = (url) => (typeof url === "string" && /^https:\/\//.test(url) ? html(url) : null);
const anchor = (url, label, className = "") => {
  const href = safeUrl(url);
  return href ? `<a${className ? ` class="${className}"` : ""} href="${href}" target="_blank" rel="noopener noreferrer">${html(label)}</a>` : html(label);
};
const sourceName = { cloudflare: "Cloudflare", github: "GitHub" };
/** A run's time as people read it, in UTC so the page says the same wherever it is opened. */
const when = (iso) => (Number.isFinite(Date.parse(iso ?? "")) ? `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC` : String(iso ?? ""));
const sourceLabel = (source) => sourceName[source] ?? source;
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/**
 * Findings with the same check, severity, heading and fix go on one card: sixteen copies of one key
 * in a repository, or forty repositories with Dependabot off, are one thing to do in many places.
 */
function groupsOf(open) {
  const groups = new Map();
  for (const entry of open) {
    const id = [entry.severity, entry.source, entry.check, headingOf(entry), entry.fix?.summary ?? ""].join("\u0000");
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(entry);
  }
  return [...groups.values()];
}

/** The links every finding in a group shares (the trail), and each one's own (its alert, its page). */
function trailOf(entries) {
  const linkSets = entries.map((entry) => [...(entry.fix?.links ?? []), ...(entry.fix?.link ? [{ label: "Open", url: entry.fix.link }] : [])]);
  const shared = (linkSets[0] ?? []).filter((link) => linkSets.every((set) => set.some((other) => other.url === link.url)));
  const sharedUrls = new Set(shared.map((link) => link.url));
  return { shared: shared.filter((link, index) => shared.findIndex((other) => other.url === link.url) === index), own: linkSets.map((set) => set.filter((link) => !sharedUrls.has(link.url))) };
}

function groupCard(entries) {
  const [first] = entries;
  const { shared, own } = trailOf(entries);
  const sameDetail = entries.every((entry) => entry.detail === first.detail);
  const keys = entries.map((entry) => entry.key).join(" ");
  const search = html([headingOf(first), first.title, first.source, ...entries.map((entry) => `${whereOf(entry)} ${entry.detail}`)].join(" ").toLowerCase());
  const items = entries.map((entry, index) => {
    const links = own[index].map((link) => anchor(link.url, link.label === "Open" ? "Open" : link.label, "chip")).join(" ");
    const detail = !sameDetail && entry.detail ? `<span class="item-detail">${html(entry.detail)}</span>` : "";
    return `<li><label class="tick"><input type="checkbox" data-key="${html(entry.key)}"><span class="item-name">${html(whereOf(entry))}</span></label>${detail}<span class="item-links">${links}</span></li>`;
  }).join("");
  const steps = (first.fix?.steps ?? []).map((step) => `<li>${html(step)}</li>`).join("");
  const trail = shared.length ? `<ol class="trail">${shared.map((link) => `<li>${anchor(link.url, link.label === "Open" ? "Where to change it" : link.label)}</li>`).join("")}</ol>` : "";
  return `<article class="card sev-${first.severity}" data-severity="${first.severity}" data-source="${html(first.source)}" data-keys="${keys}" data-search="${search}">
<header class="card-head"><span class="badge sev-${first.severity}">${first.severity}</span><span class="source">${html(sourceLabel(first.source))}</span>${entries.length > 1 ? `<span class="count">${plural(entries.length, "place")}</span>` : ""}<span class="progress" aria-live="polite"></span></header>
<h3>${html(headingOf(first))}</h3>
${first.problem ? `<p class="expected">Expected: ${html(first.title)}</p>` : ""}
${sameDetail && first.detail ? `<p class="detail">${html(first.detail)}</p>` : ""}
${first.fix?.summary ? `<div class="fix"><p class="fix-summary"><strong>Fix:</strong> ${html(first.fix.summary)}</p>${steps ? `<ol class="steps">${steps}</ol>` : ""}${trail}</div>` : ""}
<ul class="items">${items}</ul>
</article>`;
}

const style = `
:root{color-scheme:light dark;--bg:#f6f7f9;--panel:#fff;--ink:#161a1f;--dim:#5b6470;--line:#e2e5ea;--accent:#2f6fde;--critical:#c62828;--high:#e0670b;--medium:#b58900;--low:#2f7fc1;--info:#6b7480;--done:#2e7d32}
@media (prefers-color-scheme:dark){:root{--bg:#0f1216;--panel:#171b21;--ink:#e7eaee;--dim:#97a1ad;--line:#2a3038;--accent:#7aa7ff;--critical:#ff6b6b;--high:#ff9f43;--medium:#f1c40f;--low:#5dade2;--info:#95a0ab;--done:#66bb6a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1040px;margin:0 auto;padding:32px 20px 64px}
h1{font-size:28px;margin:0 0 4px}h2{font-size:19px;margin:36px 0 12px}h3{font-size:17px;margin:6px 0 4px}
.meta,.dim{color:var(--dim)}.meta{margin:0 0 20px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:18px 0}
.tile{background:var(--panel);border:1px solid var(--line);border-left:5px solid var(--sev);border-radius:10px;padding:12px 14px}
.tile b{display:block;font-size:26px;line-height:1.1}.tile span{color:var(--dim);text-transform:capitalize}
.sources{display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0;list-style:none}.sources li{background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:3px 12px;font-size:13px}
.bar{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;gap:8px;align-items:center;background:var(--bg);padding:10px 0;border-bottom:1px solid var(--line)}
.bar button{font:inherit;font-size:13px;border:1px solid var(--line);background:var(--panel);color:var(--ink);border-radius:999px;padding:4px 12px;cursor:pointer;text-transform:capitalize}
.bar button[aria-pressed=true]{border-color:var(--accent);color:var(--accent);font-weight:600}
.bar input[type=search]{flex:1;min-width:180px;font:inherit;padding:6px 10px;border-radius:8px;border:1px solid var(--line);background:var(--panel);color:var(--ink)}
.bar .done-count{margin-left:auto;font-size:13px;color:var(--dim)}
.card{background:var(--panel);border:1px solid var(--line);border-left:5px solid var(--sev);border-radius:12px;padding:14px 18px;margin:12px 0}
.card.all-done{opacity:.55}.card.all-done h3{text-decoration:line-through}
.card-head{display:flex;gap:8px;align-items:center;font-size:12px}
.badge{color:#fff;background:var(--sev);border-radius:4px;padding:1px 7px;font-weight:700;text-transform:uppercase;letter-spacing:.03em}
.source{color:var(--dim);font-weight:600}.count{color:var(--dim)}.progress{margin-left:auto;color:var(--done);font-weight:600}
.expected{margin:0;color:var(--dim);font-size:13px}.detail{margin:6px 0}
.fix{background:color-mix(in srgb,var(--accent) 7%,transparent);border-radius:8px;padding:8px 12px;margin:10px 0}
.fix p{margin:0}.steps{margin:6px 0 0;padding-left:20px}
.trail{display:flex;flex-wrap:wrap;gap:6px;list-style:none;margin:8px 0 0;padding:0;counter-reset:trail}
.trail li{counter-increment:trail}.trail li::before{content:counter(trail);display:inline-grid;place-items:center;width:18px;height:18px;margin-right:6px;border-radius:50%;background:var(--accent);color:#fff;font-size:11px;font-weight:700}
.trail a{font-weight:600}
a{color:var(--accent)}a.chip{font-size:12px;border:1px solid var(--line);border-radius:999px;padding:1px 9px;text-decoration:none;white-space:nowrap}
.items{list-style:none;margin:8px 0 0;padding:0;border-top:1px solid var(--line)}
.items li{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;padding:6px 0;border-bottom:1px solid var(--line)}
.items li:last-child{border-bottom:0}.item-links{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap}
.item-detail{flex-basis:100%;color:var(--dim);font-size:13px;padding-left:26px}
.tick{display:flex;gap:8px;align-items:center;cursor:pointer}.tick input{width:16px;height:16px;accent-color:var(--done)}
.tick input:checked+.item-name{text-decoration:line-through;color:var(--dim)}
.item-name{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px}
.plain{list-style:none;padding:0}.plain li{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:6px 0}
.sev-critical{--sev:var(--critical)}.sev-high{--sev:var(--high)}.sev-medium{--sev:var(--medium)}.sev-low{--sev:var(--low)}.sev-info{--sev:var(--info)}
.fixed-mark{color:#fff;background:var(--done);border-radius:4px;padding:1px 7px;font-size:12px;font-weight:700;text-transform:uppercase}
.hidden{display:none}footer{margin-top:40px;color:var(--dim);font-size:13px}
@media print{.bar{display:none}body{background:#fff;color:#000}.card{break-inside:avoid}a{color:#000}a[href]::after{content:" (" attr(href) ")";font-size:11px;word-break:break-all}a.chip::after{content:""}}
`;

// Filters, search, and ticks kept in this browser (localStorage, keyed by the report's run), nothing sent anywhere.
const script = `
(()=>{const store="boxpilot-audit-done:"+document.body.dataset.run;let done={};try{done=JSON.parse(localStorage.getItem(store)||"{}")}catch{}
const cards=[...document.querySelectorAll(".card")],boxes=[...document.querySelectorAll(".tick input")],state={severity:"all",source:"all",text:""};
const save=()=>{try{localStorage.setItem(store,JSON.stringify(done))}catch{}};
const paint=()=>{let ticked=0;for(const card of cards){const own=[...card.querySelectorAll(".tick input")],n=own.filter(b=>b.checked).length;ticked+=n;card.classList.toggle("all-done",n===own.length);card.querySelector(".progress").textContent=n?n+" of "+own.length+" done":"";
card.classList.toggle("hidden",(state.severity!=="all"&&card.dataset.severity!==state.severity)||(state.source!=="all"&&card.dataset.source!==state.source)||(state.text&&!card.dataset.search.includes(state.text)))}
for(const section of document.querySelectorAll("section.severity"))section.classList.toggle("hidden",!section.querySelector(".card:not(.hidden)"));
document.querySelector(".done-count").textContent=ticked+" of "+boxes.length+" ticked off"};
for(const box of boxes){box.checked=Boolean(done[box.dataset.key]);box.addEventListener("change",()=>{if(box.checked)done[box.dataset.key]=1;else delete done[box.dataset.key];save();paint()})}
for(const button of document.querySelectorAll(".bar button")){button.addEventListener("click",()=>{const kind=button.dataset.kind;state[kind]=button.dataset.value;for(const other of document.querySelectorAll('.bar button[data-kind="'+kind+'"]'))other.setAttribute("aria-pressed",String(other===button));paint()})}
document.querySelector(".bar input[type=search]").addEventListener("input",e=>{state.text=e.target.value.trim().toLowerCase();paint()});paint()})();
`;

/**
 * @param {{ startedAt: string, finishedAt: string, sources: Record<string, any>, results: any[] }} run
 * @param {{ previous?: { results: any[], carried?: { key: string }[] } | null, title?: string }} [options]
 */
export function renderHtml(run, { previous = null, title = "Audit report" } = {}) {
  const counts = countBySeverity(run.results);
  const open = findingsOf(run.results);
  const groups = groupsOf(open);
  const present = severities.filter((name) => counts[name] > 0);
  const sourcesPresent = [...new Set(open.map((entry) => entry.source))];
  const tiles = severities.filter((name) => name !== "info" || counts.info > 0).map((name) => `<div class="tile sev-${name}"><b>${counts[name]}</b><span>${name}</span></div>`).join("");
  const sources = Object.entries(run.sources).map(([name, source]) => `<li>${html(sourceLabel(name))}: ${source.ok ? `read (${plural(source.requests, "request")})` : `not read: ${html(source.message)}`}</li>`).join("");
  let since = "";
  if (previous) {
    const diff = compareRuns(previous.results, run.results, { carried: (previous.carried ?? []).map((entry) => entry.key), run });
    // A fixed finding now meets its check, so it reads as the check; what it was goes beside it.
    const fixed = diff.fixed.map((entry) => `<li><span class="fixed-mark">Fixed</span> ${html(entry.title)} <span class="dim">${html(whereOf(entry))}${entry.problem ? ` · was: ${html(entry.problem)}` : ""}</span></li>`).join("");
    since = `<h2>Since the last run</h2><p>${diff.appeared.length} new, ${diff.fixed.length} fixed, ${diff.open.length} still open, ${diff.unchecked.length} not checked this time.</p>${fixed ? `<h3>Fixed</h3><ul class="plain">${fixed}</ul>` : ""}`;
  }
  const sections = present.map((name) => {
    const cards = groups.filter((group) => group[0].severity === name).map(groupCard).join("\n");
    return `<section class="severity"><h2>${name[0].toUpperCase()}${name.slice(1)} <span class="dim">${counts[name]}</span></h2>\n${cards}</section>`;
  }).join("\n");
  const unread = run.results.filter((entry) => entry.status === "unknown" || entry.status === "unavailable");
  const notChecked = unread.length ? `<h2>Not checked</h2><ul class="plain">${unread.map((entry) => `<li><strong>${html(sourceLabel(entry.source))} · ${html(entry.subject.name)}:</strong> ${html(entry.title)} <span class="dim">${html(entry.detail)}</span></li>`).join("")}</ul>` : "";
  const filterButtons = (kind, values, label) => [`<button type="button" data-kind="${kind}" data-value="all" aria-pressed="true">${label}</button>`, ...values.map((value) => `<button type="button" data-kind="${kind}" data-value="${html(value)}" aria-pressed="false">${html(kind === "source" ? sourceLabel(value) : value)}</button>`)].join("");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>${html(title)}</title>
<style>${style}</style>
</head>
<body data-run="${html(run.startedAt)}">
<main>
<h1>${html(title)}</h1>
<p class="meta">Run ${html(when(run.startedAt))}${when(run.finishedAt) !== when(run.startedAt) ? ` to ${html(when(run.finishedAt))}` : ""}. ${plural(open.length, "open finding")} in ${plural(groups.length, "group")}.</p>
<ul class="sources">${sources}</ul>
<div class="tiles">${tiles}</div>
${since}
${open.length ? `<div class="bar" role="toolbar" aria-label="Filter findings">${filterButtons("severity", present, "All severities")}${sourcesPresent.length > 1 ? filterButtons("source", sourcesPresent, "All sources") : ""}<input type="search" placeholder="Search findings" aria-label="Search findings"><span class="done-count"></span></div>` : "<p>No open findings.</p>"}
${sections}
${notChecked}
<footer>Ticks are kept in this browser only. The audit reads with read-only tokens and changes nothing.</footer>
</main>
${open.length ? `<script>${script}</script>` : ""}
</body>
</html>
`;
}
