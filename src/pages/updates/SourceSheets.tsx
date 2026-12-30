import { useEffect, useState } from "react";
import { countOf } from "../../data";
import { readJson } from "../../http";
import { Button, CodeBlock, Field, Notice, Select, Sheet, StatusChip, TextInput, riskOf, saveFile } from "../../ui";
import { out } from "./TokenSheet";
import type { OverviewRow } from "./everything";

/*
 * The sheets of the owner's repositories and websites: what a repository still needs, which
 * repository a website is built from, and what to do about a website that does not answer.
 */

interface Step { done: boolean | null; page: string }
interface RepositorySetup {
  name: string; url: string;
  look: { done: true; path: string | null } | { done: false; path: string; adds: string[]; text: string; whole: boolean; page: string };
  alerts: Step;
  merge: { checks: Step & { names: string[] }; allowed: Step; workflow: Step & { path: string; text: string } };
}
/** A website whose repository is chosen. */
export interface SiteToLink { site: string; name: string; served?: string; repository: string | null; folder: string | null; chosen: boolean; suggested: Array<{ repository: string; folder: string; path: string }> }
export type SourceSheet = { kind: "repository"; name: string } | { kind: "script"; count: number } | { kind: "sites"; sites: SiteToLink[] } | { kind: "down"; row: OverviewRow };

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

function RepositorySheet({ name, writer, fixesOn, turnOnSecurity, onClose }: { name: string; writer: boolean; fixesOn: boolean; turnOnSecurity: (name: string) => void; onClose: () => void }) {
  const { body, error } = useRead<{ setup: RepositorySetup }>(`/api/v1/account-audit/updates/setup?repository=${encodeURIComponent(name)}`);
  const setup = body?.setup;
  const ready = Boolean(setup?.merge.checks.done);
  return (
    <Sheet title={name} kicker="Keep a repository up to date" size="lg" onClose={onClose} focusFirstField={false} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="updates-setup">
        {error && <Notice tone="danger" live title="What it needs could not be read">{error}</Notice>}
        {!setup && !error && <p className="updates-note">Reading what it needs…</p>}
        {setup && <>
          <p className="updates-note">{writer ? `BoxPilot can do each of these for you.${setup.look.done ? "" : " For the first, close this, press the button on the repository's row, and tick Have Dependabot look for new versions."}` : "BoxPilot has no token that may change this repository, so the first and the last are yours to add on GitHub. The row changes at the next read."}</p>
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
            <h3>Security fixes {fixesOn ? mark(true, "Done", "") : mark(setup.alerts.done === null ? null : false, "", setup.alerts.done ? "Alerts only" : "Off")}</h3>
            <p>With Dependabot security updates on, a fix comes as a pull request by itself.</p>
            {!fixesOn && <div className="updates-choose__own"><span className="updates-note">You can also turn them on {out(setup.alerts.page, "in its settings on GitHub")}.</span><Button risk={riskOf("repository.security.enable")} onClick={() => turnOnSecurity(name)}>Turn on security updates</Button></div>}
          </section>
          <section aria-label="Merge patch releases by themselves">
            <h3>Merge patch releases by themselves {mark(ready && setup.merge.allowed.done && setup.merge.workflow.done, "Done", "Your choice")}</h3>
            {writer && <p>BoxPilot merges patch releases (1.4.2 to 1.4.3) in the update window, once their checks pass. Turn that on under Schedule. GitHub can do it instead:</p>}
            {!writer && <p>GitHub merges a patch release (1.4.2 to 1.4.3) once the required checks pass. Anything larger waits for you.</p>}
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

const none = "none";
/** A repository and the folder in it, as one choice of the list. */
const valueOf = (repository: string, folder = "") => `${repository}#${folder}`;

function SitesSheet({ sites, repositories, csrfToken, onClose, onSaved }: { sites: SiteToLink[]; repositories: string[]; csrfToken: string; onClose: () => void; onSaved: () => void }) {
  const before = (site: SiteToLink) => ({ repository: site.chosen ? site.repository ?? "" : "", folder: site.chosen ? site.folder ?? "" : "" });
  // One repository that names it is most likely right: it is filled in, and saved only by the press on Save.
  const [choices, setChoices] = useState(() => new Map(sites.map((site) => [site.site, !site.chosen && site.suggested.length === 1 ? { repository: site.suggested[0].repository, folder: site.suggested[0].folder } : before(site)])));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = sites.filter((site) => { const [was, is] = [before(site), choices.get(site.site)!]; return was.repository !== is.repository || (is.repository && is.repository !== none && was.folder !== is.folder); });
  const choose = (site: string, choice: { repository: string; folder: string }) => setChoices((current) => new Map(current).set(site, choice));
  const one = sites.length === 1;
  async function save() {
    if (saving || !changed.length) return;
    setSaving(true);
    setError(null);
    try {
      const body = { sites: changed.map((site) => { const { repository, folder } = choices.get(site.site)!; return { site: site.site, repository: repository || null, folder: repository && repository !== none ? folder.trim().replace(/^\/+|\/+$/g, "") || null : null }; }) };
      await readJson(await fetch("/api/v1/account-audit/updates/sites", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify(body) }));
      onSaved();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "It could not be saved");
      setSaving(false);
    }
  }
  return (
    <Sheet title={one ? sites[0].name : `Repositories of ${countOf(sites.length, "website")}`} kicker="Which repository it is built from" side={one ? "center" : "right"} size={one ? "sm" : "md"} onClose={onClose} onSubmit={() => void save()} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" busy={saving} disabled={!changed.length}>{one || !changed.length ? "Save" : `Save ${changed.length}`}</Button></>}>
      <div className="updates-setup">
        <p className="updates-note">BoxPilot compares the newest commit of the repository with what is live. Saving changes nothing on GitHub or Cloudflare.</p>
        {error && <Notice tone="danger" live title="This was not saved">{error}</Notice>}
        {sites.map((site) => {
          const choice = choices.get(site.site)!;
          const suggestion = site.suggested.find((entry) => entry.repository === choice.repository);
          const others = repositories.filter((name) => !site.suggested.some((entry) => entry.repository === name && !entry.folder));
          return (
            <section key={site.site}>
              <Field label={one ? "Repository" : site.name} hint={suggestion ? `Its Worker is named in ${suggestion.path} there.` : one ? undefined : site.served}>
                <Select
                  value={choice.repository ? choice.repository === none ? none : valueOf(choice.repository, site.suggested.some((entry) => entry.repository === choice.repository && entry.folder === choice.folder) ? choice.folder : "") : ""}
                  onValueChange={(value) => { const [repository, folder = ""] = value.split("#"); choose(site.site, { repository, folder }); }}
                  options={[
                    { value: "", label: site.chosen || site.repository ? "As BoxPilot works it out" : "Not chosen" }, { value: none, label: "None: leave this website out" },
                    ...site.suggested.map((entry) => ({ value: valueOf(entry.repository, entry.folder), label: entry.folder ? `${entry.repository}, folder ${entry.folder}` : entry.repository, group: "Names this website" })),
                    ...others.map((name) => ({ value: valueOf(name), label: name, group: "Your repositories" })),
                  ]}
                />
              </Field>
              {choice.repository && choice.repository !== none && (
                <Field label={one ? "Folder" : `Folder of ${site.name}`} optional hint="If the website is one part of the repository, its folder there, such as apps/site. Only commits in that folder then count.">
                  <TextInput mono value={choice.folder} onValueChange={(folder) => choose(site.site, { ...choice, folder })} autoCapitalize="off" spellCheck={false} />
                </Field>
              )}
            </section>
          );
        })}
      </div>
    </Sheet>
  );
}

/** What an error number at a website's address means. */
function whatItMeans(answer: number | null | undefined): string {
  if (!answer) return "The name leads nowhere, or its certificate is not ready yet.";
  if ([521, 522, 523, 525, 526, 530].includes(answer)) return "Cloudflare got the request and found nothing behind this address: the project has no live version, or the address points to a server that is gone.";
  return "The website's own code answered with an error. Its log at Cloudflare says which.";
}

function DownSheet({ row, csrfToken, deploy, onClose, onSaved }: { row: OverviewRow; csrfToken: string; deploy: (row: OverviewRow) => void; onClose: () => void; onSaved: () => void }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pages = row.served?.startsWith("Pages") ?? false;
  async function leaveOut() {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await readJson(await fetch("/api/v1/account-audit/updates/sites", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ sites: [{ site: row.site, repository: none, folder: null }] }) }));
      onSaved();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "It could not be saved");
      setSaving(false);
    }
  }
  const cloudflare = (words: string) => (row.page ? out(row.page, words) : words);
  return (
    <Sheet title={row.name} kicker="It does not answer" size="md" focusFirstField={false} onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      <div className="updates-setup">
        <p>{row.reason}. {whatItMeans(row.answer)}</p>
        {error && <Notice tone="danger" live title="This was not saved">{error}</Notice>}
        <section aria-label="You still use it">
          <h3>You still use it</h3>
          {row.deploys && <div className="updates-choose__own"><span className="updates-note">Deploy the newest commit of {row.repository} again.</span><Button risk="medium" onClick={() => deploy(row)}>Deploy {row.name}</Button></div>}
          <ol>
            <li>Open {cloudflare(`${row.served} at Cloudflare`)}.</li>
            {pages
              ? <><li>Under <strong>Deployments</strong> open the newest one. If it failed, press <strong>Retry deployment</strong>. If there is none, the project has never been deployed.</li><li>Under <strong>Custom domains</strong> the address must say <strong>Active</strong>.</li></>
              : <><li>Under <strong>Deployments</strong>, if the newest version is the broken one, open the menu of the one before and press <strong>Rollback</strong>.</li><li>Under <strong>Settings</strong>, <strong>Domains &amp; Routes</strong>, the address must be listed.</li></>}
          </ol>
        </section>
        <section aria-label="You no longer use it">
          <h3>You no longer use it</h3>
          <div className="updates-choose__own"><span className="updates-note">Leave it out of this list. Nothing changes at Cloudflare.</span><Button busy={saving} onClick={() => void leaveOut()}>Leave it out</Button></div>
          <p className="updates-note">To delete it for good, open {cloudflare("its page at Cloudflare")}, then <strong>Settings</strong>, and press <strong>Delete</strong> at the bottom. That cannot be undone. BoxPilot deletes no websites.</p>
        </section>
      </div>
    </Sheet>
  );
}

export interface SourceSheetsProps { sheet: SourceSheet | null; repositories: string[]; writer: boolean; fixesOn: (name: string) => boolean; csrfToken: string; deploy: (row: OverviewRow) => void; turnOnSecurity: (name: string) => void; onClose: () => void; onSaved: () => void }

export function SourceSheets({ sheet, repositories, writer, fixesOn, csrfToken, deploy, turnOnSecurity, onClose, onSaved }: SourceSheetsProps) {
  if (!sheet) return null;
  if (sheet.kind === "repository") return <RepositorySheet name={sheet.name} writer={writer} fixesOn={fixesOn(sheet.name)} turnOnSecurity={(name) => { onClose(); turnOnSecurity(name); }} onClose={onClose} />;
  if (sheet.kind === "script") return <ScriptSheet count={sheet.count} onClose={onClose} />;
  if (sheet.kind === "down") return <DownSheet row={sheet.row} csrfToken={csrfToken} deploy={(row) => { onClose(); deploy(row); }} onClose={onClose} onSaved={onSaved} />;
  return <SitesSheet sites={sheet.sites} repositories={repositories} csrfToken={csrfToken} onClose={onClose} onSaved={onSaved} />;
}
