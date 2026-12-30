import { useState } from "react";
import { openView } from "../../activityEvents";
import { countOf } from "../../data";
import { Button, Checkbox, EmptyState, Notice, Sheet, riskOf } from "../../ui";
import { fromTo, moveRisk, versionsOf, whatItDoes } from "./moves";
import { securityOff } from "./SecuritySheet";
import type { Need, OverviewReport, OverviewRow, RunRequest } from "./everything";

/*
 * "Update everything", or the Update of one repository: what waits, each with what installing it
 * does, ticked but for the ones to look at first. The press on Update is the confirmation; the
 * server then starts them one after another (POST /updates/run).
 */

type Pull = NonNullable<OverviewRow["pulls"]>[number];
const pullKey = (row: OverviewRow, pull: Pull) => `pull:${row.name}#${pull.number}`;
const checkWords: Record<string, string> = {
  passing: "Its checks pass.", pending: "Its checks still run. It is merged once they pass.",
  failing: "Its checks fail now. BoxPilot runs them again, and merges it only if they pass.", none: "Nothing in this repository tests it. Tick it to merge it anyway.",
};

/** A website whose newest commit can be put live from here. */
const canDeploy = (row: OverviewRow) => Boolean(row.unlive && row.deploys);
/** Whether the header has anything to offer. */
export const somethingWaits = (report: OverviewReport | null) => (report?.groups ?? []).some((group) => group.rows.some((row) => (row.state === "behind" && Boolean(row.move)) || Boolean(row.pulls?.length) || canDeploy(row)));

export interface UpdateSheetProps {
  report: OverviewReport;
  /** The rows it is about; null for everything that waits. */
  only: string[] | null;
  /** A run on this server is open: it takes no more until it ends. */
  installing: boolean;
  /** What a run already works on: updates as owner/name#number, websites by their id. */
  underWay: Set<string>;
  onClose: () => void;
  /** Starts them; what went wrong in words, or null once they run. */
  onStart: (request: RunRequest) => Promise<string | null>;
  /** One that takes a password, in a dialog of its own. */
  startRow: (row: OverviewRow) => void;
  /** Asks for a token, or for a choice only the owner can make. */
  ask: (need: Need) => void;
}

export default function UpdateSheet({ report, only, installing, underWay, onClose, onStart, startRow, ask }: UpdateSheetProps) {
  const rows = report.groups.flatMap((group) => group.rows).filter((row) => !only || only.includes(row.id))
    .map((row) => (row.pulls ? { ...row, pulls: row.pulls.filter((pull) => !underWay.has(`${row.name}#${pull.number}`)) } : row));
  const server = installing ? [] : rows.filter((row) => moveRisk(row, "owner") === "medium" || moveRisk(row, "owner") === "low");
  const password = rows.filter((row) => moveRisk(row, "owner") === "high");
  const waiting = rows.filter((row) => row.kind === "repository" && (row.pulls?.length || row.setup === "look"));
  const repositories = report.writer ? waiting : [];
  const sites = report.groups.find((group) => group.id === "websites")?.rows ?? [];
  // A website that does not answer is deployed again only when it is asked for by name.
  const behindSites = rows.filter((row) => row.kind === "site" && row.deploys && (row.unlive || only) && !underWay.has(row.site!));
  const mayDeploy = (row: OverviewRow) => (row.deploys === "workflow" ? report.writer : report.deployer) === true;
  const deployable = behindSites.filter(mayDeploy);
  const withoutToken = behindSites.filter((row) => !mayDeploy(row));
  const alerting = only ? [] : rows.filter((row) => securityOff(row) && row.alertsBy?.fixable && !row.pulls?.length);
  const choices = [
    ...server.map((row) => ({ key: `row:${row.id}`, on: row.step !== "major" })),
    ...repositories.flatMap((row) => (row.pulls ?? []).map((pull) => ({ key: pullKey(row, pull), on: pull.step !== "major" && pull.checks !== "none" }))),
    ...repositories.filter((row) => row.setup === "look").map((row) => ({ key: `setup:${row.name}`, on: only !== null })),
    ...deployable.map((row) => ({ key: `site:${row.site}`, on: true })),
  ];
  const [ticked, setTicked] = useState(() => new Set(choices.filter((choice) => choice.on || choices.length === 1).map((choice) => choice.key)));
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chosen = choices.filter((choice) => ticked.has(choice.key)).length;
  const tick = (key: string, on: boolean) => setTicked((current) => { const next = new Set(current); if (on) next.add(key); else next.delete(key); return next; });

  async function submit() {
    if (starting || !chosen) return;
    setStarting(true);
    setError(null);
    const problem = await onStart({
      rows: server.filter((row) => ticked.has(`row:${row.id}`)).map((row) => row.id),
      updates: repositories.flatMap((row) => (row.pulls ?? []).filter((pull) => ticked.has(pullKey(row, pull))).map((pull) => ({ repository: row.name, number: pull.number, unchecked: pull.checks === "none" }))),
      setup: repositories.filter((row) => ticked.has(`setup:${row.name}`)).map((row) => row.name),
      sites: deployable.filter((row) => ticked.has(`site:${row.site}`)).map((row) => row.site!),
    });
    if (problem) { setError(problem); setStarting(false); }
  }

  return (
    <Sheet
      title={only ? `${behindSites.length ? "Deploy" : "Update"} ${rows.length === 1 ? rows[0].name : behindSites.length ? countOf(rows.length, "website") : countOf(rows.length, "repository", "repositories")}` : "Update everything"} kicker="Choose what to update" size="lg" focusFirstField={false} onClose={onClose} onSubmit={() => void submit()}
      footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" risk="medium" busy={starting} disabled={!chosen}>{`${only && behindSites.length ? "Deploy" : "Update"}${chosen ? ` ${chosen}` : ""}`}</Button></>}
    >
      <div className="updates-setup">
        {error && <Notice tone="danger" live title="This was not started" action={error.startsWith("Approvals") ? <Button onClick={() => openView("settings", { tab: "approvals" })}>Open Approvals</Button> : undefined}>{error}.</Notice>}
        {choices.length > 1 && <Checkbox label={`Select all ${choices.length}`} checked={chosen === choices.length} indeterminate={chosen > 0 && chosen < choices.length} onChange={(on) => setTicked(new Set(on ? choices.map((choice) => choice.key) : []))} />}

        {installing && !only && <p className="updates-note">This server's updates are being installed now. What is left can be chosen when they are done.</p>}
        {server.length > 0 && (
          <section aria-label="This server">
            <h3>This server</h3>
            <p className="updates-note">Installed one after another. The rest goes on when one of them fails.</p>
            {server.map((row) => (
              <Checkbox
                key={row.id} checked={ticked.has(`row:${row.id}`)} onChange={(on) => tick(`row:${row.id}`, on)} label={<>{row.name} <span className="updates-version">{versionsOf(row)}{row.where && `, ${row.where}`}</span></>}
                description={<>{row.step === "major" && "A new major version, which can break what is set up. "}{whatItDoes(row)}</>}
              />
            ))}
          </section>
        )}

        {!report.writer && waiting.length > 0 && (
          <Notice title="Your repositories need a token first" action={<Button onClick={() => ask({ kind: "repository-token" })}>Add a token</Button>}>
            {countOf(waiting.reduce((sum, row) => sum + (row.pulls?.length ?? 0), 0), "update")} can be merged there. The GitHub token BoxPilot has now can only read.
          </Notice>
        )}
        {repositories.length > 0 && (
          <section aria-label="Your repositories">
            <h3>Your repositories</h3>
            <p className="updates-note">BoxPilot merges each update on GitHub once its checks pass. One whose checks fail stays open, and BoxPilot says which check it is. Checks can take minutes to hours.</p>
            {repositories.map((row) => {
              const built = sites.filter((site) => site.repository === row.name).map((site) => site.name);
              return (
                <fieldset key={row.id} className="updates-choose">
                  <legend>{row.name}</legend>
                  {built.length > 0 && <p className="updates-note">{built.join(", ")} {built.length === 1 ? "is" : "are"} built from it. A merge can put a new version live.</p>}
                  {(row.pulls ?? []).map((pull) => (
                    <Checkbox
                      key={pull.number} checked={ticked.has(pullKey(row, pull))} onChange={(on) => tick(pullKey(row, pull), on)} label={pull.package ? <>{pull.package} <span className="updates-version">{fromTo(pull)}</span></> : pull.title}
                      description={<>{pull.step === "major" && "A new major version, which can need changes in your code. "}{checkWords[pull.checks ?? ""] ?? "Its checks were not read yet. BoxPilot reads them first."}</>}
                    />
                  ))}
                  {row.setup === "look" && <Checkbox checked={ticked.has(`setup:${row.name}`)} onChange={(on) => tick(`setup:${row.name}`, on)} label="Have Dependabot look for new versions" description="Opens a pull request that adds .github/dependabot.yml, or completes the one there, and merges it. New versions then show up here." />}
                </fieldset>
              );
            })}
          </section>
        )}

        {withoutToken.length > 0 && (
          <Notice title={`${withoutToken.length === 1 ? `${withoutToken[0].name} needs` : `${withoutToken.length} websites need`} a token first`} action={<Button onClick={() => ask({ kind: withoutToken.some((row) => row.deploys !== "workflow") ? "website-token" : "repository-token" })}>Add a token</Button>}>
            The {withoutToken.some((row) => row.deploys !== "workflow") ? "Cloudflare" : "GitHub"} token BoxPilot has now can only read, so it cannot deploy the newest commit.
          </Notice>
        )}
        {deployable.length > 0 && (
          <section aria-label="Your websites">
            <h3>Your websites</h3>
            <p className="updates-note">Each is built from the newest commit of its repository. If a build fails, what is live now stays live.</p>
            {deployable.map((row) => (
              <Checkbox
                key={row.site} checked={ticked.has(`site:${row.site}`)} onChange={(on) => tick(`site:${row.site}`, on)} label={<>{row.name} <span className="updates-version">from {row.repository}</span></>}
                description={row.deploys === "workflow" ? "Starts the repository's own deploy workflow on GitHub." : "Cloudflare builds and deploys it."}
              />
            ))}
          </section>
        )}

        {alerting.length > 0 && (
          <Notice title={`${countOf(alerting.reduce((sum, row) => sum + row.alertsBy!.fixable, 0), "security alert")} could be fixed too`} action={<Button risk={riskOf("repository.security.enable")} onClick={() => ask({ kind: "security", names: alerting.map((row) => row.name) })}>Turn on security updates</Button>}>
            GitHub's security updates are off in {alerting.length === 1 ? alerting[0].name : `${alerting.length} repositories`}, so no update fixes them yet.
          </Notice>
        )}

        {password.length > 0 && (
          <section aria-label="Takes your password">
            <h3>Takes your password</h3>
            {password.map((row) => <div key={row.id} className="updates-choose__own"><span className="updates-runtime"><span>{row.name} <span className="updates-version">{versionsOf(row)}</span></span><span className="updates-runtime__sub">{whatItDoes(row)}{choices.length > 0 && " Start it when the others are done."}</span></span><Button risk="high" onClick={() => startRow(row)}>Update {row.name}</Button></div>)}
          </section>
        )}
        {!choices.length && !password.length && !waiting.length && !withoutToken.length && !alerting.length && <EmptyState title="Nothing waits">What can be updated from here is up to date.</EmptyState>}
      </div>
    </Sheet>
  );
}
