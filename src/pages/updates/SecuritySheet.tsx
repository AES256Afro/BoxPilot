import { useState } from "react";
import { countOf } from "../../data";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { Button, Checkbox, Field, SecretInput, Sheet, riskOf } from "../../ui";
import { githubTokenList, githubTokenProblem, newGithubToken, out } from "./TokenSheet";
import type { OverviewRow } from "./everything";

/*
 * Turning on Dependabot's security updates (ADR-025): on GitHub for every repository at once, or
 * from here with a token that is used once and not kept, because the permission it takes reaches
 * every setting of a repository.
 */

/** Where GitHub turns a security feature on for every repository at once. */
const githubSecurity = "https://github.com/settings/security_analysis";

/** Whether a repository could have them: they are off or paused, or GitHub does not say and an alert waits for a fix. */
export const securityOff = (row: OverviewRow) => row.kind === "repository" && !row.making && (row.fixes ? !row.fixes.on || row.fixes.paused : Boolean(row.alertsBy?.fixable));

export default function SecuritySheet({ rows, names, start, onClose }: { rows: OverviewRow[]; names: string[]; start: (operation: PendingOperation) => void; onClose: () => void }) {
  const [token, setToken] = useState("");
  const [ticked, setTicked] = useState(() => new Set(names));
  const problem = githubTokenProblem(token);
  const chosen = names.filter((name) => ticked.has(name));
  const alerts = (name: string) => rows.find((row) => row.name === name)?.alertsBy?.fixable ?? 0;
  const words = chosen.length === 1 ? chosen[0] : countOf(chosen.length, "repository", "repositories");
  const save = () => {
    if (!token || problem || !chosen.length) return;
    onClose();
    start({
      operationId: "repository.security.enable", title: `Turn on security updates in ${words}`, parameters: { token, repositories: chosen },
      preview: <span>Turns on Dependabot alerts and Dependabot security updates in {chosen.slice(0, 6).join(", ")}{chosen.length > 6 && ` and ${chosen.length - 6} more`}. No code changes until an update is merged. The token is used for this and is not saved.</span>,
    });
  };
  return (
    <Sheet title="Turn on security updates" kicker={names.length === 1 ? names[0] : countOf(names.length, "repository", "repositories")} size="md" focusFirstField={false} onClose={onClose} onSubmit={save} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" risk={riskOf("repository.security.enable")} disabled={!token || Boolean(problem) || !chosen.length}>Turn on in {countOf(chosen.length, "repository", "repositories")}</Button></>}>
      <div className="updates-setup">
        <p>With them on, Dependabot opens an update for each security alert that has a fix, now and for new alerts. The updates are then listed here like the others.</p>
        <section aria-label="In every repository, on GitHub">
          <h3>In every repository, on GitHub</h3>
          <p>This takes no token.</p>
          <ol>
            <li>Open {out(githubSecurity, "GitHub's security settings")}.</li>
            <li>Beside <strong>Dependabot security updates</strong> press <strong>Enable all</strong>. The setting "Automatically enable for new repositories" is a different one: it leaves the repositories you have as they are.</li>
            <li>Come back and press <strong>Check everything</strong>.</li>
          </ol>
        </section>
        <section aria-label="In the ones you choose, from here">
          <h3>In the ones you choose, from here</h3>
          {names.length > 1 && (
            <details className="updates-runtime__more" open={names.length <= 6}>
              <summary>{chosen.length} of {names.length} chosen</summary>
              <div className="updates-choose">
                <Checkbox label={`Select all ${names.length}`} checked={chosen.length === names.length} indeterminate={chosen.length > 0 && chosen.length < names.length} onChange={(on) => setTicked(new Set(on ? names : []))} />
                {names.map((name) => <Checkbox key={name} label={name} description={alerts(name) ? `${countOf(alerts(name), "alert")} can be fixed` : undefined} checked={ticked.has(name)} onChange={(on) => setTicked((current) => { const next = new Set(current); if (on) next.add(name); else next.delete(name); return next; })} />)}
              </div>
            </details>
          )}
          <ol>
            <li>Open {out(newGithubToken("BoxPilot security updates", "Used once to turn on Dependabot security updates", 1, { administration: "write" }), "GitHub's new token page")}. The name, one day and the permission are filled in.</li>
            <li>Under <strong>Repository access</strong> choose <strong>All repositories</strong>, or <strong>Only select repositories</strong> and pick {names.length === 1 ? "this one" : "the same ones as here"}.</li>
            <li>Under <strong>Permissions</strong> check that <strong>Administration</strong> is on <strong>Read and write</strong>.</li>
            <li>Press <strong>Generate token</strong>, copy it, and paste it here.</li>
          </ol>
          <Field label="Token for this one time" hint="Starts with github_pat_. Used for this and not saved." error={problem}>
            <SecretInput value={token} onValueChange={(value) => setToken(value.trim())} />
          </Field>
          <p className="updates-note">This permission reaches every setting of a repository, so BoxPilot does not keep the token. Delete it afterwards on {out(githubTokenList, "GitHub's list of your tokens")}. It stops working after a day in any case.</p>
        </section>
      </div>
    </Sheet>
  );
}
