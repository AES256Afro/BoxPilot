import { useEffect, useState, type ReactNode } from "react";
import { countOf } from "../../data";
import { readJson } from "../../http";
import { Button, CodeBlock, Field, Notice, Panel, RelativeTime, Select, Sheet, StatusChip, saveFile, type TableColumn } from "../../ui";
import { stateChips, type OverviewGroup, type OverviewRow, type OverviewTarget } from "./everything";

/*
 * Updates, Everything: the owner's repositories and websites. What waits in each and whether what is
 * live is the newest commit come from the server (server/source-updates.mjs), which reads them with
 * the Audit's read-only tokens. Updating them is a run of its own (UpdateSheet.tsx) with a token of
 * its own (TokenSheet.tsx, ADR-024). Without that token the sheets here show the file a repository
 * needs, with GitHub's own page for adding it as a pull request.
 */

const githubTokens = "https://github.com/settings/personal-access-tokens";
/** Where Dependabot security updates are turned on for every repository at once. */
const githubSecurity = "https://github.com/settings/security_analysis";
const cloudflareTokens = "https://dash.cloudflare.com/profile/api-tokens";

interface Step { done: boolean | null; page: string }
interface RepositorySetup {
  name: string; url: string;
  look: { done: true; path: string | null } | { done: false; path: string; adds: string[]; text: string; whole: boolean; page: string };
  alerts: Step;
  merge: { checks: Step & { names: string[] }; allowed: Step; workflow: Step & { path: string; text: string } };
}
export type SourceSheet = { kind: "repository"; name: string } | { kind: "script"; count: number } | { kind: "site"; site: string; name: string; repository: string | null; chosen: boolean };

/** What the rows can start. */
export interface SourceActions {
  show: (sheet: SourceSheet) => void;
  open: (target: OverviewTarget) => void;
  /** Opens the sheet that updates these repositories, by row. */
  choose: (rows: string[]) => void;
  /** Skips one waiting update; null while BoxPilot has no token for it. */
  skip: ((row: OverviewRow, pull: NonNullable<OverviewRow["pulls"]>[number]) => void) | null;
  addToken: () => void;
  forgetToken: () => void;
  writer: boolean;
}

const out = (href: string, words: ReactNode, label?: string) => <a className="updates-runtime__link" href={href} target="_blank" rel="noreferrer" aria-label={label}>{words}</a>;
const nextWords = (row: OverviewRow) => `${row.next!.only === "patch" ? "The patch releases by themselves" : "By itself"}, ${row.next!.when}`;
const toAudit = (row: OverviewRow, open: (target: OverviewTarget) => void) => <button type="button" className="updates-link" aria-label={`Open the Audit's Setup: ${row.name}`} onClick={() => open({ view: "audit", tab: "setup" })}>Open the Audit's Setup</button>;
const checkWords = { passing: "checks pass", failing: "checks fail", pending: "checks run", none: "nothing checks it" } as const;
const state = (row: OverviewRow) => (
  <span className="updates-runtime">
    <StatusChip status={stateChips[row.state].status}>{row.state === "behind" && row.security ? "Security update" : row.state === "behind" && row.kind === "site" ? "Behind" : row.state === "behind" ? (row.waiting === 1 ? "Update waits" : "Updates wait") : stateChips[row.state].label}</StatusChip>
    {row.reason && <span className="updates-runtime__sub">{row.reason}</span>}
    {row.problemUrl && <span className="updates-runtime__sub">{out(row.problemUrl, "Its run on GitHub")}</span>}
  </span>
);

/** What each security alert still needs, in counts: an update that waits, a setting on GitHub, or a fix nobody published. */
function Alerts({ row }: { row: OverviewRow }) {
  if (!row.alerts) return null;
  const { waiting = 0, fixable = 0, unfixed = 0 } = row.alertsBy ?? {};
  const page = `${row.url}/security/dependabot`;
  return (
    <>
      {out(page, countOf(row.alerts, "security alert"), `${countOf(row.alerts, "security alert")} in ${row.name}`)}
      {waiting > 0 && <span className="updates-runtime__sub">{waiting} fixed by the updates below</span>}
      {fixable > 0 && (row.fixes === false
        ? <span className="updates-runtime__sub">{fixable} can be fixed, but GitHub makes no updates for them yet: {out(githubSecurity, "turn on Dependabot security updates", `Turn on Dependabot security updates for ${row.name}`)} (Enable all)</span>
        : <span className="updates-runtime__sub">{fixable} can be fixed, but Dependabot made no update for {fixable === 1 ? "it" : "them"}. The alert says why.</span>)}
      {unfixed > 0 && <span className="updates-runtime__sub">{unfixed} {unfixed === 1 ? "has" : "have"} no fixed version yet</span>}
      {Boolean(row.alertList?.length) && (
        <details className="updates-runtime__more">
          <summary>Which alerts</summary>
          <ul>{row.alertList!.map((alert, index) => <li key={alert.number ?? index}>{out(alert.url ?? page, alert.summary ?? alert.package ?? "Security alert")}<span className="updates-runtime__sub"> {[alert.package, alert.severity, alert.fixedIn ? `fixed in ${alert.fixedIn}` : "no fix yet"].filter(Boolean).join(", ")}</span></li>)}</ul>
        </details>
      )}
    </>
  );
}

function repositoryColumns(now: number, { show, open, choose, skip }: SourceActions): Array<TableColumn<OverviewRow>> {
  return [
    { id: "what", header: "Repository", cell: (row) => <span className="updates-runtime"><strong>{row.url ? out(row.url, row.name) : row.name}</strong>{row.private && <span className="updates-runtime__sub">private</span>}</span> },
    {
      id: "waiting", header: "Waiting", cell: (row) => (
        <span className="updates-runtime">
          <Alerts row={row} />
          {Boolean(row.waiting) && out(`${row.url}/pulls/app%2Fdependabot`, countOf(row.waiting!, "update"), `${countOf(row.waiting!, "update")} in ${row.name}`)}
          {Boolean(row.pulls?.length) && (
            <details className="updates-runtime__more">
              <summary>What they are</summary>
              <ul>{row.pulls!.map((pull) => <li key={pull.number}>{out(pull.url, pull.package ? `${pull.package} ${pull.from} to ${pull.to}` : pull.title)}{pull.checks && <span className={pull.checks === "failing" ? "updates-runtime__sub--due" : undefined}>, {checkWords[pull.checks]}</span>}{skip && pull.package && pull.step && <> <button type="button" className="updates-link" aria-label={`Skip ${pull.package} ${pull.to} in ${row.name}`} onClick={() => skip(row, pull)}>Skip</button></>}</li>)}</ul>
            </details>
          )}
          {!row.alerts && !row.waiting && <span className="updates-runtime__sub">{row.state === "current" ? "nothing" : "not known"}</span>}
        </span>
      ),
    },
    { id: "looked", header: "Dependabot looked", hideOnPhone: true, cell: (row) => <span className="updates-version"><RelativeTime at={row.lookedAt ?? null} now={now} fallback="not known" /></span> },
    { id: "state", header: "State", cell: state },
    {
      id: "next", header: "What happens next", className: "updates-next-cell", cell: (row) => (
        <span className="updates-runtime updates-next">
          {row.kind === "unread" && toAudit(row, open)}
          {row.next?.by === "itself" && <span>{nextWords(row)}</span>}
          {row.state === "current" && row.merges && <span>Patch releases merge by themselves</span>}
          {Boolean(row.pulls?.length) && <Button risk="medium" aria-label={`Update ${row.name}`} onClick={() => choose([row.id])}>Update</Button>}
          {!row.pulls?.length && row.setup === "look" && <Button risk="medium" aria-label={`Have Dependabot look: ${row.name}`} onClick={() => choose([row.id])}>Have Dependabot look</Button>}
          {!row.pulls?.length && row.next?.by === "you" && Boolean(row.alerts) && out(`${row.url}/security/dependabot`, "See the alerts on GitHub", `See the alerts on GitHub: ${row.name}`)}
          {row.setup && <button type="button" className="updates-link" aria-label={`Setup: ${row.name}`} onClick={() => show({ kind: "repository", name: row.name })}>Setup</button>}
        </span>
      ),
    },
  ];
}

const known: Record<string, string> = { homepage: "its homepage is this site", name: "it has the same name", cloudflare: "Cloudflare says so", you: "you chose it" };

function siteColumns(now: number, { show, open, choose }: SourceActions, updatable: Map<string, string>): Array<TableColumn<OverviewRow>> {
  return [
    { id: "what", header: "Website", cell: (row) => <span className="updates-runtime"><strong>{row.url ? out(row.url, row.name) : row.name}</strong>{Boolean(row.hostnames && row.hostnames.length > 1) && <span className="updates-runtime__sub">also {row.hostnames!.slice(1, 4).join(", ")}{row.hostnames!.length > 4 ? ` and ${row.hostnames!.length - 4} more` : ""}</span>}</span> },
    {
      id: "from", header: "Built from", cell: (row) => row.site && (
        <span className="updates-runtime">
          {row.repository && (row.repositoryUrl ? out(row.repositoryUrl, row.repository) : <span>{row.repository}</span>)}
          {row.repositoryBy && <span className="updates-runtime__sub">{known[row.repositoryBy]}</span>}
          <button type="button" className="updates-link" aria-label={`${row.repository ? "Change" : "Choose its repository"}: ${row.name}`} onClick={() => show({ kind: "site", site: row.site!, name: row.name, repository: row.repository ?? null, chosen: row.repositoryBy === "you" })}>{row.repository ? "Change" : "Choose its repository"}</button>
        </span>
      ),
    },
    { id: "live", header: "Deployed", cell: (row) => row.site && <span className="updates-runtime"><span className="updates-version"><RelativeTime at={row.deployedAt ?? null} now={now} fallback="not known" /></span>{row.page && <span className="updates-runtime__sub">{out(row.page, row.served)}</span>}</span> },
    { id: "state", header: "State", cell: state },
    {
      id: "next", header: "What happens next", className: "updates-next-cell", cell: (row) => <span className="updates-next">{row.kind === "unread" ? toAudit(row, open) : row.next?.by === "itself" ? <span>{nextWords(row)}</span>
        : row.state !== "behind" ? null
          : /not live/.test(row.reason ?? "") && row.page ? out(row.page, "See its deployments", `See its deployments: ${row.name}`)
            : row.repository && updatable.has(row.repository) ? <Button risk="medium" aria-label={`Update ${row.name}`} onClick={() => choose([updatable.get(row.repository!)!])}>Update</Button>
              : row.repositoryUrl ? out(row.repositoryUrl, "Open its repository", `Open its repository: ${row.name}`) : null}</span>,
    },
  ];
}

function Lacks({ group }: { group: OverviewGroup }) {
  if (!group.lacks?.length) return null;
  const github = group.id === "repositories";
  return (
    <Notice tone="warning" title={`The ${github ? "GitHub" : "Cloudflare"} token may not read everything`}>
      Open the Audit's token on {out(github ? githubTokens : cloudflareTokens, github ? "GitHub's token page" : "Cloudflare's token page")} and add: {group.lacks.map(({ permission }) => permission).join(", ")}. The token itself stays the same, so there is nothing to paste here.
      {group.lacks.some(({ permission }) => permission.startsWith("Contents")) && " Contents lets a token read your code; BoxPilot asks only for the list of files, the newest commit and .github/dependabot.yml."}
    </Notice>
  );
}

/** The repositories that have something to update, by name: what a website's Update leads to. */
export const updatableRepositories = (groups: OverviewGroup[]) => new Map(groups.flatMap((group) => group.rows).filter((row) => row.kind === "repository" && row.pulls?.length).map((row) => [row.name, row.id]));

/** What one of these groups shows in place of the app columns: its own table, what is missing above it and where it was read below. */
export function sourceView(group: OverviewGroup, now: number, actions: SourceActions, updatable: Map<string, string>) {
  const { show, choose, writer } = actions;
  const github = group.id === "repositories";
  const unwatched = group.rows.filter((row) => row.kind === "repository" && row.setup === "look").map((row) => row.id);
  return {
    columns: github ? repositoryColumns(now, actions) : siteColumns(now, actions, updatable),
    above: <>
      <Lacks group={group} />
      {github && !writer && group.rows.some((row) => row.kind === "repository") && <div className="updates-offers__row"><span className="updates-note">BoxPilot can merge the updates in your repositories once their checks pass. It needs a second GitHub token for that.</span><Button onClick={actions.addToken}>Add a token</Button></div>}
      {Boolean(group.scripted) && <div className="updates-offers__row"><span className="updates-note">{group.scripted === 1 ? "In 1 repository nothing looks for new versions." : `In ${group.scripted} repositories nothing looks for new versions.`}</span><span className="updates-nights__result">{!writer && <button type="button" className="updates-link" onClick={() => show({ kind: "script", count: group.scripted! })}>Use a script instead</button>}<Button risk="medium" onClick={() => choose(unwatched)}>{group.scripted === 1 ? "Set it up" : "Set them up together"}</Button></span></div>}
    </>,
    empty: github ? { title: "No repository has anything to update", text: "Repositories with packages are listed here once the token can read them." } : { title: "No websites", text: "A Worker or Pages project with a hostname is listed here." },
    footer: <span className="updates-runtimes__sources">
      Read: {github ? "GitHub" : "Cloudflare"} <RelativeTime at={group.readAt ?? null} now={now} fallback="never" />. {group.scheduled === false ? "The Audit's schedule is off, so BoxPilot looks only when you press Check everything." : "BoxPilot looks every six hours."}
      {github && writer && <> BoxPilot has a token that may update them. <button type="button" className="updates-link" onClick={actions.forgetToken}>Remove the token</button></>}
      {group.truncated && " Only the first 200 repositories were read."}
      {Boolean(group.unwatched?.length) && <details className="updates-runtime__more"><summary>{group.unwatched!.length} not compared</summary><ul>{group.unwatched!.map((entry) => <li key={entry.id}>{entry.url ? out(entry.url, entry.name) : entry.name}, {entry.why}{entry.site && <> <button type="button" className="updates-link" aria-label={`Change: ${entry.name}`} onClick={() => show({ kind: "site", site: entry.site!, name: entry.name, repository: "none", chosen: true })}>Change</button></>}</li>)}</ul></details>}
    </span>,
  };
}

/** Shown to the owner while a source has no token: where to add one. */
export function ConnectSources({ missing, open }: { missing: Array<"github" | "cloudflare">; open: (target: OverviewTarget) => void }) {
  const both = missing.length === 2;
  return (
    <Panel padded title={both ? "Repositories and websites" : missing[0] === "github" ? "Repositories" : "Websites"}>
      <p className="updates-note">Not connected. With {both ? "two read-only tokens" : "a read-only token"} BoxPilot lists {missing.includes("github") && "the updates and security alerts that wait in your GitHub repositories"}{both && ", and "}{missing.includes("cloudflare") && "whether each website on Cloudflare runs its newest commit"}. The Audit uses the same {both ? "tokens" : "token"}; its Setup names every permission, with the page to make {both ? "them" : "it"} on.</p>
      <div className="updates-install__actions"><Button onClick={() => open({ view: "audit", tab: "setup" })}>Open the Audit's Setup</Button></div>
    </Panel>
  );
}

/** One read for a sheet, with what went wrong said in it. */
function useRead<T>(path: string) {
  const [answer, setAnswer] = useState<{ body: T | null; error: string | null }>({ body: null, error: null });
  useEffect(() => {
    let gone = false;
    void (async () => {
      try { const body = await readJson<T>(await fetch(path)); if (!gone) setAnswer({ body, error: null }); } catch (error) { if (!gone) setAnswer({ body: null, error: error instanceof Error ? error.message : "It could not be read" }); }
    })();
    return () => { gone = true; };
  }, [path]);
  return answer;
}

const asPullRequest = <>On GitHub press Commit changes and choose <strong>Create a new branch</strong>: that makes it a pull request, so its checks run first.</>;
const mark = (done: boolean | null, yes: string, no: string) => <StatusChip status={done === null ? "unknown" : done ? "good" : "neutral"}>{done === null ? "Not read" : done ? yes : no}</StatusChip>;

function RepositorySheet({ name, writer, onClose }: { name: string; writer: boolean; onClose: () => void }) {
  const { body, error } = useRead<{ setup: RepositorySetup }>(`/api/v1/account-audit/updates/setup?repository=${encodeURIComponent(name)}`);
  const setup = body?.setup;
  const ready = Boolean(setup?.merge.checks.done);
  return (
    <Sheet title={name} kicker="Keep a repository up to date" size="lg" onClose={onClose} focusFirstField={false} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="updates-setup">
        {error && <Notice tone="danger" live title="What it needs could not be read">{error}</Notice>}
        {!setup && !error && <p className="updates-note">Reading what it needs…</p>}
        {setup && <>
          <p className="updates-note">{writer ? "BoxPilot adds the first one for you, with Have Dependabot look. The other two are settings of the repository, which its token may not change." : "These are yours to add on GitHub. The row changes at the next read."}</p>
          <section aria-label="Look for new versions">
            <h3>Look for new versions {mark(setup.look.done, "Done", "Missing")}</h3>
            {setup.look.done
              ? <p>{setup.look.path ? <>Dependabot looks at all of its packages, as <code>{setup.look.path}</code> says.</> : "Nothing in it has versions to look for."}</p>
              : <>
                <p>{setup.look.whole ? <>Adds <code>{setup.look.path}</code>. Dependabot then looks every weekday at its {setup.look.adds.join(", ")} packages.</> : <>Add these lines under <code>updates:</code> in <code>{setup.look.path}</code>, indented like the entries there. Dependabot then looks at its {setup.look.adds.join(", ")} packages too.</>} It offers a new release after three days, in case it is withdrawn, and a security fix at once.</p>
                <p>{out(setup.look.page, setup.look.whole ? "Add the file on GitHub, already filled in" : "Edit the file on GitHub")}. {asPullRequest}</p>
                <CodeBlock label={setup.look.path} maxHeight="18rem">{setup.look.text}</CodeBlock>
              </>}
          </section>
          <section aria-label="Security fixes">
            <h3>Security fixes {mark(setup.alerts.done, "Alerts are on", "Alerts are off")}</h3>
            <p>{setup.alerts.done ? "Dependabot security updates" : "Dependabot alerts and Dependabot security updates"}, {out(setup.alerts.page, "in its security settings")}, make a fix come as a pull request by itself.</p>
          </section>
          <section aria-label="Merge patch releases by themselves">
            <h3>Merge patch releases by themselves {mark(ready && setup.merge.allowed.done && setup.merge.workflow.done, "Done", "Your choice")}</h3>
            <p>GitHub merges a patch release (1.4.2 to 1.4.3) once the required checks pass. Anything larger waits for you.</p>
            <ol>
              <li>{mark(setup.merge.checks.done, "Done", "Missing")} A check that must pass: {setup.merge.checks.names.length ? <>{setup.merge.checks.names.join(", ")}.</> : <>{out(setup.merge.checks.page, "add a rule on GitHub")} for the default branch with "Require status checks to pass", and choose its checks.</>}</li>
              <li>{mark(setup.merge.allowed.done, "Done", "Off")} {setup.merge.allowed.done ? "GitHub may merge by itself." : <>Tick "Allow auto-merge" {out(setup.merge.allowed.page, "in its settings")}.</>}</li>
              <li>{mark(setup.merge.workflow.done, "Done", "Missing")} {setup.merge.workflow.done ? <><code>{setup.merge.workflow.path}</code> asks for it.</> : ready ? <>{out(setup.merge.workflow.page, "Add the workflow on GitHub, already filled in")}. {asPullRequest}</> : "The workflow that asks for it. It is offered here once a check has to pass: without one, GitHub would merge what nothing tested."}</li>
            </ol>
            {ready && !setup.merge.workflow.done && <CodeBlock label={setup.merge.workflow.path} maxHeight="18rem">{setup.merge.workflow.text}</CodeBlock>}
            {ready && <p className="updates-note">GitHub may not start workflows that run on a push after such a merge. If one of them deploys a website, its row under Websites says when the newest commit is not live.</p>}
          </section>
        </>}
      </div>
    </Sheet>
  );
}

function ScriptSheet({ count, onClose }: { count: number; onClose: () => void }) {
  const { body, error } = useRead<{ script: string }>("/api/v1/account-audit/updates/script");
  return (
    <Sheet title={`Have Dependabot look in ${countOf(count, "repository", "repositories")}`} kicker="A script for your computer" size="lg" onClose={onClose} focusFirstField={false} footer={<><Button onClick={onClose}>Close</Button>{body && <Button variant="primary" onClick={() => saveFile("add-dependabot.sh", body.script, "text/x-shellscript")}>Save the script</Button>}</>}>
      <div className="updates-setup">
        <p>It opens one pull request in each of these repositories that adds <code>.github/dependabot.yml</code>, written for the packages in it. It never writes to a default branch. Take out the lines of repositories you want to leave alone.</p>
        <p>It runs on your computer with your own GitHub sign-in, through {out("https://cli.github.com", "GitHub's command line, gh")}. Sign in with <code>gh auth login</code>, then run <code>sh add-dependabot.sh</code> (on Windows, in Git Bash). BoxPilot does not run it.</p>
        {error && <Notice tone="danger" live title="The script could not be read">{error}</Notice>}
        {body && <CodeBlock label="add-dependabot.sh" wrap={false} maxHeight="24rem">{body.script}</CodeBlock>}
      </div>
    </Sheet>
  );
}

function SiteSheet({ sheet, repositories, csrfToken, onClose, onSaved }: { sheet: Extract<SourceSheet, { kind: "site" }>; repositories: string[]; csrfToken: string; onClose: () => void; onSaved: () => void }) {
  const [choice, setChoice] = useState(sheet.chosen ? sheet.repository ?? "" : "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await readJson(await fetch("/api/v1/account-audit/updates/site", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ site: sheet.site, repository: choice || null }) }));
      onSaved();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "It could not be saved");
      setSaving(false);
    }
  }
  return (
    <Sheet title={sheet.name} kicker="Which repository it is built from" side="center" size="sm" onClose={onClose} onSubmit={() => void save()} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={saving}>Save</Button></>}>
      <Field label="Repository" hint="BoxPilot compares its newest commit with what is live. Nothing on GitHub or Cloudflare changes." error={error ?? undefined}>
        <Select value={choice} onValueChange={setChoice} options={[{ value: "", label: "As BoxPilot works it out" }, { value: "none", label: "None: leave this site out" }, ...repositories.map((name) => ({ value: name, label: name }))]} />
      </Field>
    </Sheet>
  );
}

export function SourceSheets({ sheet, repositories, writer, csrfToken, onClose, onSaved }: { sheet: SourceSheet | null; repositories: string[]; writer: boolean; csrfToken: string; onClose: () => void; onSaved: () => void }) {
  if (!sheet) return null;
  if (sheet.kind === "repository") return <RepositorySheet name={sheet.name} writer={writer} onClose={onClose} />;
  if (sheet.kind === "script") return <ScriptSheet count={sheet.count} onClose={onClose} />;
  return <SiteSheet sheet={sheet} repositories={repositories} csrfToken={csrfToken} onClose={onClose} onSaved={onSaved} />;
}
