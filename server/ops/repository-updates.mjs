/**
 * Updates in the owner's GitHub repositories (ADR-024). Saving the token is high and the owner's: it
 * can change every repository it was given. What is done with it is medium, the owner's, and fixed in
 * server/repository-writer.mjs: merge Dependabot's update once its checks pass, have Dependabot redo
 * or skip one, run failed checks again, and open a pull request with dependabot.yml. Turning on
 * GitHub's security updates is high: it takes a token that may administer the repositories, given for
 * that one job (ADR-025, server/repository-settings.mjs).
 */
import { defineOperation } from "./registry.mjs";
import { isRepoName } from "../../packages/audit/src/github/client.mjs";
import { writerCredential } from "../repository-writer.mjs";

const minutes = (count) => count * 60_000;
/** How many updates one round looks at; server/repository-run.mjs asks for the rest in the next. */
export const roundLimit = 40;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNumber = (value) => Number.isInteger(value) && value > 0 && value < 1e9;
const isTime = (value) => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
const isAsked = (value) => value === undefined || value === null || (isObject(value) && ["rebase", "checks", "recreate"].includes(value.what) && /^[0-9a-f]{40}$/.test(value.sha) && isTime(value.at) && Object.keys(value).length === 3);
const isUpdate = (value) => isObject(value) && isRepoName(value.repository) && isNumber(value.number) && [value.unchecked, value.anyway].every((flag) => [undefined, true, false].includes(flag)) && isAsked(value.asked) && Object.keys(value).every((key) => ["repository", "number", "unchecked", "anyway", "asked"].includes(key));

export function repositoryUpdateOperations() {
  return [
    defineOperation({
      // high: whoever holds this token can change the code in every repository it was given.
      id: "repository.updates.connect", title: "Save a GitHub token that may update your repositories", risk: "high", minimumRole: "owner", timeoutMs: minutes(3),
      description: "Saves a fine-grained GitHub token as a root-only credential, and checks first that GitHub accepts it. BoxPilot uses it to merge Dependabot's updates once their checks pass, to run failed checks again, to ask Dependabot to redo or skip an update, and to open a pull request that adds dependabot.yml. The token is never shown again and is sent to GitHub's API only. If the check fails, the token saved before stays.",
      parameters: { fields: { token: { type: "string", secret: true, maxLength: 4096, validate: (value) => (/^\S{20,4096}$/.test(value) ? null : "must be the token exactly as GitHub showed it, with no spaces") } } },
      run: async (parameters, { credentials, runUnit, progress }) => {
        const before = await credentials.read(writerCredential).catch(() => null);
        await credentials.set({ name: writerCredential, value: parameters.token });
        try {
          const checked = await runUnit.runTask("repository.updates.token.check", {}, { timeoutMs: minutes(1) });
          if (!checked?.ok) throw new Error(checked?.reason ?? "GitHub did not accept the token");
          progress?.(`Saved the token as the root-only credential ${writerCredential}; it is not written to this log.`, "stdout");
          return { saved: true, login: checked.login ?? null, expiresOn: checked.expiresOn ?? null };
        } catch (error) {
          if (before) await credentials.set({ name: writerCredential, value: before }).catch(() => {});
          else await credentials.remove({ name: writerCredential }).catch(() => {});
          progress?.(before ? "Put back the token saved before." : "Did not keep the token.", "stderr");
          throw error;
        }
      },
    }),
    defineOperation({
      id: "repository.updates.disconnect", title: "Forget the GitHub token that may update your repositories", risk: "medium", minimumRole: "owner", timeoutMs: 30_000,
      description: "Removes the token from this server. BoxPilot goes on reading what waits in your repositories and can no longer install it. Delete the token on GitHub too.",
      parameters: { fields: {} },
      run: async (_parameters, { credentials }) => ({ forgotten: await credentials.remove({ name: writerCredential }).then(() => true, () => false) }),
    }),
    defineOperation({
      id: "repository.updates.merge", title: "Update your repositories", risk: "medium", minimumRole: "owner", timeoutMs: minutes(16),
      description: "Merges each of these Dependabot updates whose checks pass. One that conflicts, or fails on older code, is made again by Dependabot; failed checks run once more. An update whose checks still fail is not merged, and the job says which check it is. The owner can have one merged all the same where the update cannot be why: the default branch fails that check too, or the change is BoxPilot's own to dependabot.yml.",
      parameters: { fields: { updates: { type: "array", validate: (value) => (value.length > 0 && value.length <= roundLimit && value.every(isUpdate) && new Set(value.map((entry) => `${entry.repository}#${entry.number}`.toLowerCase())).size === value.length ? null : `must be 1 to ${roundLimit} different pull requests, each with its repository and number`) } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("repository.updates.merge", { updates: parameters.updates }, { timeoutMs: minutes(15), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "repository.updates.skip", title: "Skip an update in a repository", risk: "medium", minimumRole: "owner", timeoutMs: minutes(3),
      description: "Asks Dependabot to close this update and not to offer that version again. A newer version still comes. To undo it, open the pull request on GitHub again.",
      parameters: { fields: { repository: { type: "string", validate: (value) => (isRepoName(value) ? null : "must be a name like owner/repository") }, number: { type: "number", validate: (value) => (isNumber(value) ? null : "must be the pull request's number") }, step: { type: "string", enum: ["major", "minor", "patch"] } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("repository.updates.skip", { repository: parameters.repository, number: parameters.number, step: parameters.step }, { timeoutMs: minutes(2), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "repository.updates.setup", title: "Have Dependabot look in your repositories", risk: "medium", minimumRole: "owner", timeoutMs: minutes(16),
      description: "Opens a pull request in each of these repositories that adds .github/dependabot.yml, or adds to it the packages it leaves out. From then on Dependabot looks every weekday.",
      parameters: { fields: { repositories: { type: "array", validate: (value) => (value.length > 0 && value.length <= roundLimit && value.every(isRepoName) && new Set(value.map((name) => name.toLowerCase())).size === value.length ? null : `must be 1 to ${roundLimit} different names like owner/repository`) } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("repository.updates.setup", { repositories: parameters.repositories }, { timeoutMs: minutes(15), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // high: GitHub lets only a token that may administer a repository switch these on.
      id: "repository.security.enable", title: "Turn on security updates in your repositories", risk: "high", minimumRole: "owner", timeoutMs: minutes(16),
      description: "Turns on Dependabot alerts and Dependabot security updates in each of these repositories. Dependabot then opens a pull request for each alert that has a fix, and nothing in your code changes until one is merged. The token is used for this job only and is not saved. Delete it on GitHub afterwards.",
      parameters: { fields: {
        token: { type: "string", secret: true, maxLength: 4096, validate: (value) => (/^github_pat_\S{20,4000}$/.test(value) ? null : "must be a fine-grained token exactly as GitHub showed it: it starts with github_pat_") },
        repositories: { type: "array", validate: (value) => (value.length > 0 && value.length <= 200 && value.every(isRepoName) && new Set(value.map((name) => name.toLowerCase())).size === value.length ? null : "must be 1 to 200 different names like owner/repository") },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("repository.security.enable", { token: parameters.token, repositories: parameters.repositories }, { timeoutMs: minutes(15), logPath: jobLog?.path ?? null }),
    }),
  ];
}
