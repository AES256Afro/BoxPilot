import { useState } from "react";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { Button, Field, SecretInput, Sheet, riskOf } from "../../ui";

/* The GitHub token that may update the owner's repositories (ADR-024): where to make it, what it may do, and where to paste it. */

/** GitHub fills its form in from the address: the name, a year, and each permission below. */
const writerTokenPage = `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({ name: "BoxPilot updates", description: "Lets BoxPilot merge Dependabot's updates once their checks pass", expires_in: "366", contents: "write", pull_requests: "write", actions: "write", workflows: "write" })}`;
export const tokenListPage = "https://github.com/settings/personal-access-tokens";

const permissions = [
  ["Contents", "to merge an update"], ["Pull requests", "to ask Dependabot to redo or skip one, and to add dependabot.yml"], ["Actions", "to run failed checks again"], ["Workflows", "to merge an update of a GitHub Action"],
];

/** What is wrong with what was pasted, before it goes anywhere. */
function tokenProblem(token: string): string | undefined {
  if (!token) return undefined;
  if (/^gh[pousr]_/.test(token)) return "This is a classic token, which reaches everything in every repository. Make a fine-grained one with the link above: it starts with github_pat_.";
  return /^github_pat_\S{20,}$/.test(token) ? undefined : "A fine-grained token starts with github_pat_ and has no spaces.";
}

export default function TokenSheet({ start, onClose }: { start: (operation: PendingOperation) => void; onClose: () => void }) {
  const [token, setToken] = useState("");
  const problem = tokenProblem(token);
  const save = () => {
    if (!token || problem) return;
    onClose();
    start({
      operationId: "repository.updates.connect", title: "Save the GitHub token that may update your repositories", parameters: { token },
      preview: <span>Asks GitHub whether it accepts the token, then saves it on this server, readable by root only. It is never shown again. BoxPilot merges only what you start here, and what you let the update window take.</span>,
    });
  };
  return (
    <Sheet title="Let BoxPilot update your repositories" kicker="GitHub token" size="md" focusFirstField={false} onClose={onClose} onSubmit={save} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" risk={riskOf("repository.updates.connect")} disabled={!token || Boolean(problem)}>Check and save</Button></>}>
      <div className="updates-setup">
        <p>The Audit's token can only read. To merge updates, BoxPilot needs a second one.</p>
        <ol>
          <li>Open <a className="updates-runtime__link" href={writerTokenPage} target="_blank" rel="noreferrer">GitHub's new token page</a>. The name, a year and the permissions are filled in.</li>
          <li>Under <strong>Repository access</strong> choose <strong>All repositories</strong>, or <strong>Only select repositories</strong> and pick the ones BoxPilot may update.</li>
          <li>Under <strong>Permissions</strong> check these four, each on <strong>Read and write</strong>:<ul>{permissions.map(([name, why]) => <li key={name}>{name}, {why}</li>)}</ul></li>
          <li>Press <strong>Generate token</strong>, copy it, and paste it here. GitHub shows it once.</li>
        </ol>
        <Field label="Token" hint="Starts with github_pat_. Checked with GitHub, then saved on this server for root alone." error={problem}>
          <SecretInput value={token} onValueChange={(value) => setToken(value.trim())} />
        </Field>
        <p className="updates-note">BoxPilot uses it for these four things only, but the token itself can change the code in every repository you give it. An agent can propose an update, and nothing it proposes runs until you approve it. You can take it back at any time on <a className="updates-runtime__link" href={tokenListPage} target="_blank" rel="noreferrer">GitHub's list of your tokens</a>.</p>
      </div>
    </Sheet>
  );
}
