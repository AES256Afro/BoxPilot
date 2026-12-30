import type { ReactNode } from "react";
import { countOf } from "../../data";
import { Button, Notice, Panel, RelativeTime, StatusChip, riskOf, type TableColumn } from "../../ui";
import { securityOff } from "./SecuritySheet";
import type { SiteToLink, SourceSheet } from "./SourceSheets";
import { cloudflareTokenList, githubTokenList, out } from "./TokenSheet";
import { stateChips, type Need, type OverviewGroup, type OverviewRow, type OverviewTarget } from "./everything";

/*
 * Updates, Everything: the owner's repositories and websites. What waits in each and whether what is
 * live is the newest commit come from the server (server/source-updates.mjs), which reads them with
 * the Audit's read-only tokens. Each row has the button that fixes its state, and where only GitHub
 * or Cloudflare can fix it, the page and what to press there. The same fix for several rows is
 * offered once, above the table.
 */

/** What the rows can start. */
export interface SourceActions {
  show: (sheet: SourceSheet) => void;
  open: (target: OverviewTarget) => void;
  /** Opens the sheet that updates these repositories and deploys these websites, by row. */
  choose: (rows: string[]) => void;
  /** Skips one waiting update; null while BoxPilot has no token for it. */
  skip: ((row: OverviewRow, pull: NonNullable<OverviewRow["pulls"]>[number]) => void) | null;
  /** Asks the owner for what is missing: a token, or a choice only they can make. */
  ask: (need: Need) => void;
  forgetToken: (place: "repositories" | "websites") => void;
  writer: boolean; deployer: boolean;
}

const nextWords = (row: OverviewRow) => `${row.next!.only === "patch" ? "The patch releases by themselves" : "By itself"}, ${row.next!.when}`;
const toAudit = (row: OverviewRow, open: (target: OverviewTarget) => void) => <button type="button" className="updates-link" aria-label={`Open the Audit's Setup: ${row.name}`} onClick={() => open({ view: "audit", tab: "setup" })}>Open the Audit's Setup</button>;
const checkWords = { passing: "checks pass", failing: "checks fail", pending: "checks run", none: "nothing checks it" } as const;
/** The state in the words of what is wrong: "could not be checked" is left for a read that failed. */
function stateWords(row: OverviewRow): string {
  if (row.down) return "Does not answer";
  if (row.unlive) return "Not live";
  if (row.state === "unknown" && row.site && !row.repository) return "Repository not known";
  if (row.state === "unknown" && row.setup === "look") return "Not set up";
  if (row.state !== "behind") return stateChips[row.state].label;
  return row.security ? "Security update" : row.kind === "site" ? "Behind" : row.waiting === 1 ? "Update waits" : "Updates wait";
}
const state = (row: OverviewRow) => (
  <span className="updates-runtime">
    <StatusChip status={row.down ? "warning" : stateChips[row.state].status}>{stateWords(row)}</StatusChip>
    {row.reason && <span className="updates-runtime__sub">{row.reason}</span>}
    {row.problemUrl && <span className="updates-runtime__sub">{out(row.problemUrl, "Its run on GitHub")}</span>}
    {row.problem && <span className="updates-runtime__sub updates-runtime__sub--due">The last try from here did not work: {row.problem.reason}.{row.problem.page && <> {out(row.problem.page, "Open the page for it", `Open the page for it: ${row.name}`)}</>}</span>}
  </span>
);

/** The alerts of a repository by the package they are about, with what fixes them: one update of a package fixes all of its own. */
function Alerts({ row, ask }: { row: OverviewRow; ask: SourceActions["ask"] }) {
  if (!row.alerts) return null;
  const { waiting = 0, fixable = 0, unfixed = 0 } = row.alertsBy ?? {};
  const page = `${row.url}/security/dependabot`;
  const packages = row.packages ?? [];
  const about = (name: string) => `${page}?q=${encodeURIComponent(`is:open package:${name}`)}`;
  return (
    <>
      <span>{out(page, countOf(row.alerts, "security alert"), `${countOf(row.alerts, "security alert")} in ${row.name}`)}{packages.length > 0 && packages.length < row.alerts && <> in {countOf(packages.length, "package")}</>}</span>
      {waiting > 0 && <span className="updates-runtime__sub">{waiting} fixed by the updates below</span>}
      {fixable > 0 && Boolean(row.pulls?.length) && <span className="updates-runtime__sub">{fixable} {fixable === 1 ? "has a fix" : "have a fix"} and no update yet{securityOff(row) && <>: <button type="button" className="updates-link" aria-label={`Turn on security updates in ${row.name}`} onClick={() => ask({ kind: "security", names: [row.name] })}>turn on security updates</button></>}</span>}
      {unfixed > 0 && <span className="updates-runtime__sub">{unfixed} {unfixed === 1 ? "has" : "have"} no fixed version yet</span>}
      {packages.length > 0 && (
        <details className="updates-runtime__more">
          <summary>By package</summary>
          <ul>{packages.map((entry) => <li key={`${entry.package} ${entry.manifest}`}>{out(about(entry.package), entry.package, `Alerts about ${entry.package} in ${row.name}`)}<span className="updates-runtime__sub"> {[countOf(entry.count, "alert"), entry.count === 1 ? entry.severity : `the worst ${entry.severity}`, entry.fixedIn ? `fixed in ${entry.fixedIn}` : "no fixed version yet", entry.development ? "used for development only" : null, entry.manifest].filter(Boolean).join(", ")}</span></li>)}</ul>
        </details>
      )}
    </>
  );
}

/** What fixes a repository's state: a button, or GitHub's page with what to press there. Used by its own row and by the websites built from it. */
function repositoryFix(row: OverviewRow, { open, choose, ask }: SourceActions, forName = row.name): ReactNode {
  if (row.kind === "unread") return toAudit(row, open);
  if (row.pulls?.length) return <Button risk="medium" aria-label={`Update ${forName}`} onClick={() => choose([row.id])}>Update</Button>;
  if (row.making) return <span className="updates-runtime__sub">BoxPilot looks again within half an hour</span>;
  if (row.alertsBy?.fixable) {
    if (securityOff(row)) return <Button risk={riskOf("repository.security.enable")} aria-label={`Turn on security updates: ${forName}`} onClick={() => ask({ kind: "security", names: [row.name] })}>Turn on security updates</Button>;
    return <>{out(`${row.url}/security/dependabot`, "Open the alerts on GitHub", `Open the alerts on GitHub: ${forName}`)}<span className="updates-runtime__sub">Open one and press "Create Dependabot security update". If it cannot be made, the alert says why.</span></>;
  }
  if (row.setup === "look") return <Button risk="medium" aria-label={`Have Dependabot look: ${forName}`} onClick={() => choose([row.id])}>Have Dependabot look</Button>;
  if (row.lookPage) return <>{out(row.lookPage, "Have it look now, on GitHub", `Have it look now, on GitHub: ${forName}`)}<span className="updates-runtime__sub">Press "Recent update jobs" beside a file, then "Check for updates".</span></>;
  if (row.alerts) return <span className="updates-runtime__sub">Nothing to do until a fixed version is published</span>;
  return null;
}

function repositoryColumns(now: number, actions: SourceActions): Array<TableColumn<OverviewRow>> {
  const { show, ask, skip, writer } = actions;
  return [
    { id: "what", header: "Repository", cell: (row) => <span className="updates-runtime"><strong>{row.url ? out(row.url, row.name) : row.name}</strong>{row.private && <span className="updates-runtime__sub">private</span>}</span> },
    {
      id: "waiting", header: "Waiting", cell: (row) => (
        <span className="updates-runtime">
          <Alerts row={row} ask={ask} />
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
    { id: "looked", header: "Dependabot looked", hideOnPhone: true, cell: (row) => <span className="updates-version"><RelativeTime at={row.lookedAt ?? null} now={now} fallback={row.kind === "unread" ? "not read" : row.setup === "look" ? "not set up" : "not found"} /></span> },
    { id: "state", header: "State", cell: state },
    {
      id: "next", header: "What happens next", className: "updates-next-cell", cell: (row) => (
        <span className="updates-runtime updates-next">
          {row.next?.by === "itself" && <span>{nextWords(row)}</span>}
          {row.state === "current" && row.merges && <span>Patch releases merge by themselves</span>}
          {repositoryFix(row, actions)}
          {(row.setup === "look" || (row.setup === "merge" && !writer)) && <button type="button" className="updates-link" aria-label={`Setup: ${row.name}`} onClick={() => show({ kind: "repository", name: row.name })}>Setup</button>}
        </span>
      ),
    },
  ];
}

const known: Record<string, string> = { config: "its Cloudflare config names this Worker", homepage: "its homepage is this site", name: "it has the same name", cloudflare: "Cloudflare says so", you: "you chose it" };
const toLink = (row: OverviewRow): SiteToLink => ({ site: row.site!, name: row.name, served: row.served, repository: row.repository ?? null, folder: row.folder ?? null, chosen: row.repositoryBy === "you", suggested: row.suggested ?? [] });

/** What fixes a website's state. */
function siteFix(row: OverviewRow, repository: OverviewRow | undefined, actions: SourceActions): ReactNode {
  const { show, open, choose, ask } = actions;
  if (row.kind === "unread") return toAudit(row, open);
  if (row.down) return <Button aria-label={`What to do: ${row.name}`} onClick={() => show({ kind: "down", row })}>What to do</Button>;
  if (row.unlive) {
    if (row.deploys) return <Button risk="medium" aria-label={`Deploy ${row.name}`} onClick={() => choose([row.id])}>Deploy</Button>;
    const byHand = <span className="updates-runtime__sub">{row.connectable ? "Or run" : "Run"} {row.script ? <><code>{row.script}</code> of {row.repository}</> : "its deploy"} on the computer it was deployed from</span>;
    if (row.connectable) return <><Button risk={riskOf("website.builds.connect")} aria-label={`Connect ${row.name} to its repository`} onClick={() => ask({ kind: "connect", sites: [row.site!] })}>Connect it to its repository</Button>{byHand}</>;
    return (
      <>
        {byHand}
        <details className="updates-runtime__more">
          <summary>How to deploy it from here</summary>
          <ul>
            <li>Add a file <code>wrangler.jsonc</code> to the repository that names {row.served}. {out("https://developers.cloudflare.com/workers/wrangler/configuration/", "What goes in it")}.</li>
            <li>Press Check everything. This row then offers to connect it.</li>
          </ul>
        </details>
      </>
    );
  }
  if (!row.repository) return <Button aria-label={`Choose its repository: ${row.name}`} onClick={() => show({ kind: "sites", sites: [toLink(row)] })}>Choose its repository</Button>;
  if (row.next?.by === "itself") return <span>{nextWords(row)}</span>;
  return repository && row.state !== "current" ? repositoryFix(repository, actions, row.name) : null;
}

function siteColumns(now: number, actions: SourceActions, repositories: Map<string, OverviewRow>): Array<TableColumn<OverviewRow>> {
  return [
    { id: "what", header: "Website", cell: (row) => <span className="updates-runtime"><strong>{row.url ? out(row.url, row.name) : row.name}</strong>{Boolean(row.hostnames && row.hostnames.length > 1) && <span className="updates-runtime__sub">also {row.hostnames!.slice(1, 4).join(", ")}{row.hostnames!.length > 4 ? ` and ${row.hostnames!.length - 4} more` : ""}</span>}</span> },
    {
      id: "from", header: "Built from", cell: (row) => row.site && (
        <span className="updates-runtime">
          {row.repository ? <>
            {row.repositoryUrl ? out(row.repositoryUrl, row.repository) : <span>{row.repository}</span>}
            <span className="updates-runtime__sub">{[row.folder && `folder ${row.folder}`, row.repositoryBy && known[row.repositoryBy]].filter(Boolean).join(", ")}</span>
            <button type="button" className="updates-link" aria-label={`Change the repository of ${row.name}`} onClick={() => actions.show({ kind: "sites", sites: [toLink(row)] })}>Change</button>
          </> : <span className="updates-runtime__sub">{row.suggested?.length ? `not chosen, perhaps ${row.suggested[0].repository}` : "not chosen"}</span>}
        </span>
      ),
    },
    { id: "live", header: "Deployed", cell: (row) => row.site && <span className="updates-runtime"><span className="updates-version"><RelativeTime at={row.deployedAt ?? null} now={now} fallback="not known" /></span>{row.page && <span className="updates-runtime__sub">{out(row.page, row.served)}</span>}</span> },
    { id: "state", header: "State", cell: state },
    { id: "next", header: "What happens next", className: "updates-next-cell", cell: (row) => <span className="updates-runtime updates-next">{siteFix(row, repositories.get(row.repository ?? ""), actions)}</span> },
  ];
}

function Lacks({ group }: { group: OverviewGroup }) {
  if (!group.lacks?.length) return null;
  const github = group.id === "repositories";
  return (
    <Notice tone="warning" title={`The ${github ? "GitHub" : "Cloudflare"} token may not read everything`}>
      Open the Audit's token on {out(github ? githubTokenList : cloudflareTokenList, github ? "GitHub's token page" : "Cloudflare's token page")} and add: {group.lacks.map(({ permission }) => permission).join(", ")}. The token itself stays the same, so there is nothing to paste here.
      {group.lacks.some(({ permission }) => permission.startsWith("Contents")) && " Contents lets a token read your code. BoxPilot asks for the list of files, the newest commit, .github/dependabot.yml, the workflows that deploy, and the Cloudflare config that names a website."}
    </Notice>
  );
}

/** One fix for several rows, in a line above the table. */
const Offer = ({ children, action }: { children: ReactNode; action: ReactNode }) => <div className="updates-offers__row"><span className="updates-note">{children}</span><span className="updates-nights__result">{action}</span></div>;

function RepositoryOffers({ group, actions }: { group: OverviewGroup; actions: SourceActions }) {
  const { show, choose, ask, writer } = actions;
  const off = group.rows.filter(securityOff);
  const waiting = off.reduce((sum, row) => sum + (row.alertsBy?.fixable ?? 0), 0);
  const unwatched = group.rows.filter((row) => row.kind === "repository" && row.setup === "look").map((row) => row.id);
  return (
    <>
      {!writer && group.rows.some((row) => row.kind === "repository") && <Offer action={<Button onClick={() => ask({ kind: "repository-token" })}>Add a token</Button>}>BoxPilot can merge the updates in your repositories once their checks pass. It needs a second GitHub token for that.</Offer>}
      {(off.length > 1 || Boolean(off[0] && !off[0].alertsBy?.fixable)) && <Offer action={<Button risk={riskOf("repository.security.enable")} onClick={() => ask({ kind: "security", names: off.map((row) => row.name) })}>{off.length === 1 ? "Turn them on" : `Turn them on in ${off.length}`}</Button>}>{off.length === 1 ? `GitHub's security updates are off in ${off[0].name}` : `GitHub's security updates are off in ${off.length} repositories`}{waiting > 0 ? `, where ${countOf(waiting, "alert")} could be fixed` : ""}.</Offer>}
      {Boolean(group.scripted) && <Offer action={<>{!writer && <button type="button" className="updates-link" onClick={() => show({ kind: "script", count: group.scripted! })}>Use a script instead</button>}<Button risk="medium" onClick={() => choose(unwatched)}>{group.scripted === 1 ? "Set it up" : "Set them up together"}</Button></>}>{group.scripted === 1 ? "In 1 repository nothing looks for new versions." : `In ${group.scripted} repositories nothing looks for new versions.`}</Offer>}
    </>
  );
}

function SiteOffers({ group, actions }: { group: OverviewGroup; actions: SourceActions }) {
  const { show, choose, ask, deployer } = actions;
  const unknown = group.rows.filter((row) => row.site && !row.repository && !row.down);
  const guessed = unknown.filter((row) => row.suggested?.length).length;
  const unlive = group.rows.filter((row) => row.unlive && row.deploys);
  const connectable = group.rows.filter((row) => row.connectable);
  const cloudflare = group.rows.some((row) => row.connectable || row.deploys === "pages" || row.deploys === "build");
  return (
    <>
      {unknown.length > 1 && <Offer action={<Button onClick={() => show({ kind: "sites", sites: unknown.map(toLink) })}>Choose them</Button>}>BoxPilot does not know which repositories {unknown.length} websites are built from.{guessed > 0 && ` It found a likely one for ${guessed}.`}</Offer>}
      {unlive.length > 1 && <Offer action={<Button risk="medium" onClick={() => choose(unlive.map((row) => row.id))}>Deploy them</Button>}>The newest commit of {unlive.length} websites is not live.</Offer>}
      {(connectable.length > 1 || Boolean(connectable[0] && !connectable[0].unlive)) && <Offer action={<Button risk={riskOf("website.builds.connect")} onClick={() => ask({ kind: "connect", sites: connectable.map((row) => row.site!) })}>{connectable.length === 1 ? "Connect it" : "Choose which"}</Button>}>{connectable.length === 1 ? `${connectable[0].name} is` : `${connectable.length} websites are`} deployed from a computer. Cloudflare can build {connectable.length === 1 ? "it from its repository" : "them from their repositories"} instead.</Offer>}
      {!deployer && cloudflare && <Offer action={<Button onClick={() => ask({ kind: "website-token" })}>Add a token</Button>}>BoxPilot can have Cloudflare deploy the newest commit of your websites. It needs a second Cloudflare token for that.</Offer>}
    </>
  );
}

/** The repositories by name: what a website's row leads to. */
export const repositoryRows = (groups: OverviewGroup[]) => new Map(groups.flatMap((group) => group.rows).filter((row) => row.kind === "repository").map((row) => [row.name, row]));

/** What one of these groups shows in place of the app columns: its own table, the offers above it and where it was read below. */
export function sourceView(group: OverviewGroup, now: number, actions: SourceActions, repositories: Map<string, OverviewRow>) {
  const { show, writer, deployer, forgetToken } = actions;
  const github = group.id === "repositories";
  return {
    columns: github ? repositoryColumns(now, actions) : siteColumns(now, actions, repositories),
    above: <><Lacks group={group} />{github ? <RepositoryOffers group={group} actions={actions} /> : <SiteOffers group={group} actions={actions} />}</>,
    empty: github ? { title: "No repository has anything to update", text: "Repositories with packages are listed here once the token can read them." } : { title: "No websites", text: "A Worker or Pages project with a hostname is listed here." },
    footer: <span className="updates-runtimes__sources">
      Read: {github ? "GitHub" : "Cloudflare"} <RelativeTime at={group.readAt ?? null} now={now} fallback="never" />. {group.scheduled === false ? "The Audit's schedule is off, so BoxPilot looks only when you press Check everything." : "BoxPilot looks every six hours."}
      {(github ? writer : deployer) && <> BoxPilot has a token that may {github ? "update" : "deploy"} them. <button type="button" className="updates-link" aria-label={`Remove the ${github ? "GitHub" : "Cloudflare"} token`} onClick={() => forgetToken(github ? "repositories" : "websites")}>Remove the token</button></>}
      {group.truncated && " Only the first 200 repositories were read."}
      {Boolean(group.unused?.length) && <details className="updates-runtime__more"><summary>{countOf(group.unused!.length, "domain")} with no website</summary><ul>{group.unused!.map((domain) => <li key={domain.name}>{domain.page ? out(domain.page, domain.name) : domain.name}</li>)}<li>Nothing is served at these names. A domain can still be used for mail. If you do not need one, turn off <strong>Auto-renew</strong> where you bought it.</li></ul></details>}
      {Boolean(group.unwatched?.length) && <details className="updates-runtime__more"><summary>{group.unwatched!.length} not compared</summary><ul>{group.unwatched!.map((entry) => <li key={entry.id}>{entry.url ? out(entry.url, entry.name) : entry.name}, {entry.why}{entry.site && <> <button type="button" className="updates-link" aria-label={`Change the repository of ${entry.name}`} onClick={() => show({ kind: "sites", sites: [{ site: entry.site!, name: entry.name, repository: "none", folder: null, chosen: true, suggested: [] }] })}>Change</button></>}</li>)}</ul></details>}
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
