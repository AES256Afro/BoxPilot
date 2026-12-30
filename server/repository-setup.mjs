/**
 * What a repository needs so its packages stay up to date by themselves, as files and links. BoxPilot
 * writes the text. The owner adds it on GitHub's own "new file" page, or for many at once with a
 * script that uses their own login; with a token that may update the repositories (ADR-024) BoxPilot
 * adds the first of them, dependabot.yml, as a pull request.
 */
const configPath = ".github/dependabot.yml";
const mergePath = ".github/workflows/dependabot-auto-merge.yml";
/** v3.1.0. Pinned by commit: this step decides what merges by itself. */
const metadataAction = "dependabot/fetch-metadata@25dd0e34f4fe68f24cc83900b1fe3fe149efef98 # v3.1.0";
/** GitHub's own name for the group of patch updates below; the page reads it back from the pull request. */
export const patchGroup = "patches";

const block = ({ ecosystem, directories }) => `  - package-ecosystem: ${ecosystem}
    directories:
${directories.map((directory) => `      - ${JSON.stringify(directory)}`).join("\n")}
    schedule:
      interval: daily
    groups:
      ${patchGroup}:
        update-types: [patch]
`;

/** A whole dependabot.yml for these package lists. */
export const dependabotFile = (lists) => `# Dependabot looks every weekday and opens a pull request for each new version.
# Patch releases come together in one. Security fixes come at once.
version: 2
updates:
${lists.map(block).join("\n")}`;

/**
 * An existing dependabot.yml with these package lists added, or null when the text has no place for
 * them that is certain: `updates` must be its last key and its entries plain list items.
 */
export function withMissing(text, lists) {
  const lines = String(text).replace(/\s+$/, "").split("\n");
  const keys = lines.flatMap((line) => line.match(/^([A-Za-z][\w-]*)\s*:/)?.[1] ?? []);
  const items = lines.flatMap((line) => line.match(/^(\s*)-\s+(?:"|')?[a-z][a-z-]*(?:"|')?\s*:/)?.[1] ?? []);
  if (keys.at(-1) !== "updates" || !items.length || /\t/.test(items[0]) || items[0].length > 8) return null;
  return `${lines.join("\n")}\n${lists.map((list) => block(list).replace(/^ {2}(?=\S| )/gm, items[0])).join("")}`;
}

/** The workflow that asks GitHub to merge a patch update once the branch's required checks pass. */
const mergeWorkflow = (method) => `name: Merge Dependabot's patch updates
on: pull_request
permissions:
  contents: write
  pull-requests: write
jobs:
  merge:
    if: github.event.pull_request.user.login == 'dependabot[bot]'
    runs-on: ubuntu-latest
    steps:
      - id: update
        uses: ${metadataAction}
      # GitHub waits for the required checks, then merges.
      - if: steps.update.outputs.update-type == 'version-update:semver-patch'
        run: gh pr merge --auto --${method} "$PR_URL"
        env:
          PR_URL: \${{ github.event.pull_request.html_url }}
          GH_TOKEN: \${{ github.token }}
`;

/** GitHub's page for a new file with the name and text filled in; its button offers a pull request. */
const newFilePage = (repository, path, text) => `${repository.url}/new/${encodeURIComponent(repository.defaultBranch)}?${new URLSearchParams({ filename: path, value: text })}`;

/** The package lists in the repository that its dependabot.yml does not name. */
export const uncovered = (repository) => (repository.lists ?? []).filter((list) => !(repository.config?.ecosystems ?? []).includes(list.ecosystem));

/**
 * The steps for one repository, each with where it stands: looking for new versions, then letting
 * GitHub merge the patches. Merging by itself is only offered where a check has to pass first.
 */
export function repositorySetup(repository) {
  const missing = uncovered(repository);
  const { allowed, checks, workflow, methods } = repository.merge;
  const text = repository.config ? missing.map(block).join("\n") : dependabotFile(missing);
  const merging = mergeWorkflow(methods[0] ?? "merge");
  return {
    name: repository.name, url: repository.url,
    look: !missing.length ? { done: true, path: repository.config?.path ?? null }
      : { done: false, path: repository.config?.path ?? configPath, adds: missing.map((list) => list.ecosystem), text, whole: !repository.config, page: repository.config ? `${repository.url}/edit/${encodeURIComponent(repository.defaultBranch)}/${repository.config.path}` : newFilePage(repository, configPath, text) },
    alerts: { done: repository.alerts ? !repository.alerts.off : null, page: `${repository.url}/settings/security_analysis` },
    merge: {
      checks: { done: checks ? checks.length > 0 : null, names: checks ?? [], page: `${repository.url}/settings/rules/new?target=branch` },
      allowed: { done: allowed, page: `${repository.url}/settings#merge-button-settings` },
      workflow: { done: Boolean(workflow), path: workflow ?? mergePath, text: merging, page: newFilePage(repository, mergePath, merging) },
    },
  };
}

const quoted = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** One script for every repository with no dependabot.yml: it opens a pull request in each, with the login of whoever runs it. */
export function setupScript(repositories) {
  const missing = repositories.filter((repository) => !repository.config && uncovered(repository).length);
  return `#!/bin/sh
# Opens one pull request in each repository below that adds ${configPath}, so Dependabot looks for
# new versions there. It uses your own GitHub login (gh, https://cli.github.com, after "gh auth login")
# and never writes to a default branch. Take out the lines of repositories you want to leave alone.
set -u
branch=add-dependabot

add() {
  repository=$1; base=$2; content=$3
  if gh api "repos/$repository/contents/${configPath}?ref=$base" >/dev/null 2>&1; then echo "$repository: has one already"; return; fi
  head=$(gh api "repos/$repository/git/ref/heads/$base" --jq .object.sha) &&
    gh api "repos/$repository/git/refs" -f "ref=refs/heads/$branch" -f "sha=$head" >/dev/null &&
    gh api -X PUT "repos/$repository/contents/${configPath}" -f "message=Look for new versions with Dependabot" -f "branch=$branch" -f "content=$content" >/dev/null &&
    gh pr create --repo "$repository" --base "$base" --head "$branch" --title "Look for new versions with Dependabot" --body "Adds ${configPath}: Dependabot looks every weekday and opens a pull request for each new version." ||
    echo "$repository: not done"
}

${missing.map((repository) => `add ${quoted(repository.name)} ${quoted(repository.defaultBranch)} ${quoted(Buffer.from(dependabotFile(uncovered(repository))).toString("base64"))}`).join("\n")}
`;
}
