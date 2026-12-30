/**
 * Putting the owner's websites up to date at Cloudflare (ADR-025). Saving the token is high and the
 * owner's, as is connecting a Worker to its repository: from then on every new commit goes live by
 * itself. Deploying the newest commit is medium and the owner's. What each may ask of Cloudflare is
 * fixed in server/website-deployer.mjs.
 */
import { defineOperation } from "./registry.mjs";
import { isRepoName } from "../../packages/audit/src/github/client.mjs";
import { deployerCredential, siteParts } from "../website-deployer.mjs";

const minutes = (count) => count * 60_000;
/** How many websites one round takes. */
export const siteLimit = 40;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isTime = (value) => typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
const isFolder = (value) => typeof value === "string" && (value === "" || (/^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*){0,4}$/.test(value) && value.length <= 300 && !value.includes("..")));
const isWorkflow = (value) => typeof value === "string" && /^\.github\/workflows\/[A-Za-z0-9._-]{0,80}deploy[A-Za-z0-9._-]{0,80}\.ya?ml$/.test(value) && !/release/i.test(value) && !value.includes("..");
const isAsked = (value) => value === undefined || value === null || (isObject(value) && ["pages", "build", "dispatch", "rerun"].includes(value.what) && /^[0-9a-f-]{1,40}$/.test(value.id) && isTime(value.at) && Object.keys(value).length === 3);
const only = (value, keys) => Object.keys(value).every((key) => keys.includes(key));
const different = (list) => list.length > 0 && list.length <= siteLimit && new Set(list.map((entry) => entry?.site)).size === list.length;
const isDeploy = (value) => isObject(value) && siteParts(value.site) !== null && isAsked(value.asked) && only(value, ["site", "repository", "workflow", "asked"])
  // A workflow is a repository's: both, or neither.
  && ((value.workflow ?? null) === null ? (value.repository ?? null) === null : isWorkflow(value.workflow) && isRepoName(value.repository));
const isConnection = (value) => isObject(value) && siteParts(value.site)?.kind === "worker" && isRepoName(value.repository) && isFolder(value.folder) && only(value, ["site", "repository", "folder"]);

export function websiteUpdateOperations() {
  return [
    defineOperation({
      // high: whoever holds this token can put another version of every website live.
      id: "website.updates.connect", title: "Save a Cloudflare token that may deploy your websites", risk: "high", minimumRole: "owner", timeoutMs: minutes(3),
      description: "Saves a Cloudflare token as a root-only credential, and checks first that Cloudflare accepts it. BoxPilot uses it to build and deploy the newest commit of a website's own repository, and to connect a Worker to its repository. The token is never shown again and is sent to Cloudflare's API only. If the check fails, the token saved before stays.",
      parameters: { fields: { token: { type: "string", secret: true, maxLength: 4096, validate: (value) => (/^\S{20,4096}$/.test(value) ? null : "must be the token exactly as Cloudflare showed it, with no spaces") } } },
      run: async (parameters, { credentials, runUnit, progress }) => {
        const before = await credentials.read(deployerCredential).catch(() => null);
        await credentials.set({ name: deployerCredential, value: parameters.token });
        try {
          const checked = await runUnit.runTask("website.updates.token.check", {}, { timeoutMs: minutes(1) });
          if (!checked?.ok) throw new Error(checked?.reason ?? "Cloudflare did not accept the token");
          progress?.(`Saved the token as the root-only credential ${deployerCredential}; it is not written to this log.`, "stdout");
          return { saved: true, expiresOn: checked.expiresOn ?? null };
        } catch (error) {
          if (before) await credentials.set({ name: deployerCredential, value: before }).catch(() => {});
          else await credentials.remove({ name: deployerCredential }).catch(() => {});
          progress?.(before ? "Put back the token saved before." : "Did not keep the token.", "stderr");
          throw error;
        }
      },
    }),
    defineOperation({
      id: "website.updates.disconnect", title: "Forget the Cloudflare token that may deploy your websites", risk: "medium", minimumRole: "owner", timeoutMs: 30_000,
      description: "Removes the token from this server. BoxPilot goes on reading whether each website runs its newest commit and can no longer deploy it. Delete the token at Cloudflare too.",
      parameters: { fields: {} },
      run: async (_parameters, { credentials }) => ({ forgotten: await credentials.remove({ name: deployerCredential }).then(() => true, () => false) }),
    }),
    defineOperation({
      id: "website.updates.deploy", title: "Put the newest commit of your websites live", risk: "medium", minimumRole: "owner", timeoutMs: minutes(16),
      description: "Has Cloudflare build each of these websites from the newest commit of its own repository, or starts the repository's own deploy workflow. A build that fails changes nothing: what was live stays live.",
      parameters: { fields: { sites: { type: "array", validate: (value) => (different(value) && value.every(isDeploy) ? null : `must be 1 to ${siteLimit} different websites`) } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("website.updates.deploy", { sites: parameters.sites }, { timeoutMs: minutes(15), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // high: from then on whoever can push to the repository changes what is live.
      id: "website.builds.connect", title: "Have Cloudflare build your websites from their repositories", risk: "high", minimumRole: "owner", timeoutMs: minutes(16),
      confirm: () => "connect",
      description: "Connects each Worker to the repository whose Cloudflare config names it. Cloudflare then builds and deploys every new commit on its default branch. Nothing is built now, and what is live stays until the next commit or deploy. To undo it, press Disconnect under the Worker's Settings, Build at Cloudflare; an older version can be put back under its Deployments.",
      parameters: { fields: { sites: { type: "array", validate: (value) => (different(value) && value.every(isConnection) ? null : `must be 1 to ${siteLimit} different Workers, each with its repository`) } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("website.builds.connect", { sites: parameters.sites }, { timeoutMs: minutes(15), logPath: jobLog?.path ?? null }),
    }),
  ];
}
