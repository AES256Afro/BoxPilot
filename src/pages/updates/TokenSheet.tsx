import { useState, type ReactNode } from "react";
import type { PendingOperation } from "../../shell/ApproveDialog";
import { Button, Field, SecretInput, Sheet, riskOf, type KnownOperation } from "../../ui";

/* The two tokens that let BoxPilot change something: GitHub's for the repositories (ADR-024) and Cloudflare's for the websites (ADR-025). Where to make each, what it may do, and where to paste it. */

/** GitHub fills its form in from the address: the name, how long it works, and each permission. */
export const newGithubToken = (name: string, description: string, days: number, permissions: Record<string, string>) => `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({ name, description, expires_in: String(days), ...permissions })}`;
export const githubTokenList = "https://github.com/settings/personal-access-tokens";
export const cloudflareTokenList = "https://dash.cloudflare.com/profile/api-tokens";
/** Cloudflare drops a permission it does not know without a word, and does not document the one for builds: step 2 names all three. */
const newCloudflareToken = `${cloudflareTokenList}?${new URLSearchParams({ permissionGroupKeys: JSON.stringify([{ key: "workers_scripts", type: "read" }, { key: "page", type: "edit" }, { key: "workers_ci", type: "edit" }]), accountId: "*", zoneId: "all", name: "BoxPilot websites" })}`;

/** What is wrong with a pasted GitHub token, before it goes anywhere. */
export function githubTokenProblem(token: string): string | undefined {
  if (!token) return undefined;
  if (/^gh[pousr]_/.test(token)) return "This is a classic token, which reaches everything in every repository. Make a fine-grained one with the link above: it starts with github_pat_.";
  return /^github_pat_\S{20,}$/.test(token) ? undefined : "A fine-grained token starts with github_pat_ and has no spaces.";
}
function cloudflareTokenProblem(token: string): string | undefined {
  if (!token) return undefined;
  if (/^(github_pat|gh[pousr])_/.test(token)) return "This is a GitHub token. Cloudflare's is made with the link above.";
  return /^\S{30,}$/.test(token) ? undefined : "Paste the token exactly as Cloudflare showed it: at least 30 characters, with no spaces.";
}

export const out = (href: string, words: ReactNode, label?: string) => <a className="updates-runtime__link" href={href} target="_blank" rel="noreferrer" aria-label={label}>{words}</a>;

export type TokenPlace = "repositories" | "websites";
const kinds: Record<TokenPlace, { title: string; kicker: string; operationId: KnownOperation; named: string; does: string; hint: string; problem: (token: string) => string | undefined; steps: ReactNode; after: ReactNode }> = {
  repositories: {
    title: "Let BoxPilot update your repositories", kicker: "GitHub token", operationId: "repository.updates.connect", named: "Save the GitHub token that may update your repositories",
    does: "Asks GitHub whether it accepts the token, then saves it on this server, readable by root only. It is never shown again. BoxPilot merges only what you start here, and what you let the update window take.",
    hint: "Starts with github_pat_. Checked with GitHub, then saved on this server for root alone.", problem: githubTokenProblem,
    steps: <>
      <li>Open {out(newGithubToken("BoxPilot updates", "Lets BoxPilot merge Dependabot's updates once their checks pass", 366, { contents: "write", pull_requests: "write", actions: "write", workflows: "write" }), "GitHub's new token page")}. The name, a year and the permissions are filled in.</li>
      <li>Under <strong>Repository access</strong> choose <strong>All repositories</strong>, or <strong>Only select repositories</strong> and pick the ones BoxPilot may update.</li>
      <li>Under <strong>Permissions</strong> check these four, each on <strong>Read and write</strong>:<ul>
        <li>Contents, to merge an update</li><li>Pull requests, to ask Dependabot to redo or skip one, and to add dependabot.yml</li><li>Actions, to run failed checks and deploy workflows again</li><li>Workflows, to merge an update of a GitHub Action</li>
      </ul></li>
      <li>Press <strong>Generate token</strong>, copy it, and paste it here. GitHub shows it once.</li>
    </>,
    after: <>BoxPilot uses it for these things only, but the token itself can change the code in every repository you give it. An agent can propose an update, and nothing it proposes runs until you approve it. You can take it back at any time on {out(githubTokenList, "GitHub's list of your tokens")}.</>,
  },
  websites: {
    title: "Let BoxPilot deploy your websites", kicker: "Cloudflare token", operationId: "website.updates.connect", named: "Save the Cloudflare token that may deploy your websites",
    does: "Asks Cloudflare whether it accepts the token and which permissions it has, then saves it on this server, readable by root only. It is never shown again. BoxPilot deploys only what you start here.",
    hint: "Checked with Cloudflare, then saved on this server for root alone.", problem: cloudflareTokenProblem,
    steps: <>
      <li>Open {out(newCloudflareToken, "Cloudflare's new token page")}. The name and the permissions are filled in.</li>
      <li>Under <strong>Permissions</strong> check these three. Press <strong>Add more</strong> for one that is missing:<ul>
        <li>Account · Workers Scripts · Read</li><li>Account · Workers Builds Configuration · Edit</li><li>Account · Cloudflare Pages · Edit</li>
      </ul></li>
      <li>Under <strong>Account Resources</strong> choose <strong>Include</strong> and your account.</li>
      <li>Press <strong>Continue to summary</strong>, then <strong>Create Token</strong>. Copy it and paste it here. Cloudflare shows it once.</li>
    </>,
    after: <>Make it under My Profile, as the link does: Cloudflare starts builds only for a person's own token, not for one of the account. BoxPilot uses it to build the newest commit of a website's own repository. The token itself can change what every website of the account shows. You can take it back at any time on {out(cloudflareTokenList, "Cloudflare's list of your tokens")}.</>,
  },
};

export default function TokenSheet({ place, start, onClose }: { place: TokenPlace; start: (operation: PendingOperation) => void; onClose: () => void }) {
  const [token, setToken] = useState("");
  const kind = kinds[place];
  const problem = kind.problem(token);
  const save = () => {
    if (!token || problem) return;
    onClose();
    start({ operationId: kind.operationId, title: kind.named, parameters: { token }, preview: <span>{kind.does}</span> });
  };
  return (
    <Sheet title={kind.title} kicker={kind.kicker} size="md" focusFirstField={false} onClose={onClose} onSubmit={save} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" risk={riskOf(kind.operationId)} disabled={!token || Boolean(problem)}>Check and save</Button></>}>
      <div className="updates-setup">
        <p>The Audit's token can only read. To {place === "repositories" ? "merge updates" : "put a new version of a website live"}, BoxPilot needs a second one.</p>
        <ol>{kind.steps}</ol>
        <Field label="Token" hint={kind.hint} error={problem}>
          <SecretInput value={token} onValueChange={(value) => setToken(value.trim())} />
        </Field>
        <p className="updates-note">{kind.after}</p>
      </div>
    </Sheet>
  );
}
