/**
 * The Audit's operations (M117, ADR-021). Saving a token is high and the owner's: it lets this
 * server read the whole Cloudflare account or every repository. A token that can change anything is
 * refused where Cloudflare or GitHub says so. Forgetting one is medium. The run and the list of saved
 * tokens are internal reads the Audit service makes; nothing here can be scheduled, put in a flow or
 * proposed by an agent, and none of it writes outside this server's credential store.
 */
import { defineOperation } from "./registry.mjs";
import { auditCredentials, auditSources } from "../audit.mjs";
import { writerCredential } from "../repository-writer.mjs";
import { deployerCredential } from "../website-deployer.mjs";
import { parseServiceAccount } from "../../packages/audit/src/index.mjs";

const minutes = (count) => count * 60_000;
const sourceField = { type: "string", enum: auditSources };
const sourceName = { cloudflare: "Cloudflare", github: "GitHub", google: "Google Cloud" };
const repoPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;

function savedTokens(names) {
  return Object.fromEntries(auditSources.map((source) => {
    const entry = names.find((item) => item.name === auditCredentials[source]);
    return [source, { saved: Boolean(entry), savedAt: entry?.updatedAt ?? entry?.createdAt ?? null }];
  }));
}

const watched = { fields: { githubRepos: { type: "array", optional: true, validate: (value) => (value.length <= 100 && value.every((name) => typeof name === "string" && repoPattern.test(name) && !name.includes("..")) ? null : "must be up to 100 names like owner/repository") } } };
const isFolder = (value) => typeof value === "string" && value.length <= 300 && /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*){0,4}$/.test(value) && !value.includes("..");
/** What the service already knows of the websites: the folders they are built from, and the Workers nobody has to look up. */
const updatesFields = { fields: {
  ...watched.fields,
  folders: { type: "array", optional: true, validate: (value) => (value.length <= 200 && value.every((entry) => entry !== null && typeof entry === "object" && repoPattern.test(entry.repository) && !entry.repository.includes("..") && isFolder(entry.folder) && Object.keys(entry).length === 2) ? null : "must be up to 200 folders, each with its repository") },
  settled: { type: "array", optional: true, validate: (value) => (value.length <= 200 && value.every((name) => typeof name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(name)) ? null : "must be up to 200 names of Workers") },
} };
const watchedNames = (parameters) => ({ githubRepos: Array.isArray(parameters.githubRepos) ? parameters.githubRepos : [] });

export function auditOperations() {
  return [
    defineOperation({
      id: "audit.tokens.inspect", title: "List the saved Cloudflare, GitHub and Google tokens", risk: "low", readOnly: true, internal: true, minimumRole: "owner", timeoutMs: 30_000,
      parameters: { fields: {} },
      run: async (_parameters, { credentials }) => {
        const names = await credentials.listNames().catch(() => []);
        const writer = names.find((item) => item.name === writerCredential);
        const deployer = names.find((item) => item.name === deployerCredential);
        return { tokens: savedTokens(names), writer: { saved: Boolean(writer), savedAt: writer?.updatedAt ?? writer?.createdAt ?? null }, deployer: { saved: Boolean(deployer), savedAt: deployer?.updatedAt ?? deployer?.createdAt ?? null } };
      },
    }),
    defineOperation({
      id: "audit.collect", title: "Run the audit", risk: "low", readOnly: true, internal: true, minimumRole: "owner", timeoutMs: minutes(7),
      parameters: watched,
      run: (parameters, { runUnit }) => runUnit.runTask("audit.collect", watchedNames(parameters), { timeoutMs: minutes(6) }),
    }),
    defineOperation({
      // The same tokens and the same account as the audit, so the same rule: the owner's, and BoxPilot's own to start.
      id: "audit.updates.collect", title: "Read what waits in the repositories and websites", risk: "low", readOnly: true, internal: true, minimumRole: "owner", timeoutMs: minutes(9),
      parameters: updatesFields,
      run: (parameters, { runUnit }) => runUnit.runTask("audit.updates", { ...watchedNames(parameters), folders: parameters.folders ?? [], settled: parameters.settled ?? [] }, { timeoutMs: minutes(8) }),
    }),
    defineOperation({
      // high: whoever holds this token can read the whole account or every repository.
      id: "audit.connect", title: "Save a read-only audit token", risk: "high", minimumRole: "owner", timeoutMs: minutes(3),
      description: "Saves a read-only Cloudflare or GitHub token, or a Google Cloud service account's JSON key, as a root-only credential for the Audit, and checks it first: it must work, and a token that can change your account or repositories is refused. The token is never shown again, never sent anywhere but its own API, and no other part of BoxPilot can use it. If the check fails, the token saved before stays.",
      parameters: { fields: {
        source: sourceField,
        // A Google service account key is a JSON file with spaces and line breaks; a token has neither.
        token: { type: "string", secret: true, maxLength: 16_384, validate: (value) => (/^\S{20,4096}$/.test(value) || /^\s*\{[\s\S]{20,16000}\}\s*$/.test(value) ? null : "must be the token exactly as it was shown (20 to 4096 characters, no spaces), or a service account's JSON key file") },
      } },
      run: async (parameters, { credentials, runUnit, progress }) => {
        const name = auditCredentials[parameters.source];
        const isJson = /^\s*\{/.test(parameters.token);
        if (isJson !== (parameters.source === "google")) throw new Error(parameters.source === "google" ? "Google Cloud takes the service account's JSON key file, not a token." : `That is a JSON file, not a ${sourceName[parameters.source]} token.`);
        // Only the fields the sign-in uses are kept, which also keeps it under the store's size limit.
        let value = parameters.token;
        if (isJson) {
          const account = parseServiceAccount(parameters.token);
          value = JSON.stringify({ type: "service_account", client_email: account.clientEmail, private_key: account.privateKey, private_key_id: account.privateKeyId, project_id: account.projectId });
        }
        const before = await credentials.read(name).catch(() => null);
        await credentials.set({ name, value });
        let checked;
        try {
          checked = await runUnit.runTask("audit.token.check", { source: parameters.source }, { timeoutMs: minutes(1) });
          if (!checked?.ok) throw new Error(checked?.reason ?? `${sourceName[parameters.source]} did not accept the token`);
        } catch (error) {
          if (before) await credentials.set({ name, value: before }).catch(() => {});
          else await credentials.remove({ name }).catch(() => {});
          progress?.(before ? "Put back the token saved before." : "Did not keep the token.", "stderr");
          throw error;
        }
        progress?.(`Saved the ${sourceName[parameters.source]} audit token as the root-only credential ${name}; it is not written to this log.`, "stdout");
        return {
          source: parameters.source,
          saved: true,
          kind: checked.kind ?? null,
          login: checked.login ?? null,
          expiresOn: checked.expiresOn ?? null,
          readOnly: checked.readOnly,
          ...(checked.readOnly === null ? { warnings: [parameters.source === "google"
            ? "Google does not show a service account its own roles. Check that it has only API Keys Viewer on your projects."
            : parameters.source === "cloudflare"
            ? "Cloudflare would not show this token its own permissions, so BoxPilot could not confirm it only reads. Add User · API Tokens · Read (or Account · Account API Tokens · Read) so it can."
            : "GitHub does not show a fine-grained token's permissions to the token itself. Check that every permission you gave it is Read."] } : {}),
        };
      },
    }),
    defineOperation({
      id: "audit.disconnect", title: "Forget an audit token", risk: "medium", minimumRole: "owner", timeoutMs: 30_000,
      description: "Removes the saved Cloudflare or GitHub audit token from this server. The audit stops reading that source; earlier results stay until the next run. Delete the token in Cloudflare or GitHub too.",
      parameters: { fields: { source: sourceField } },
      run: async (parameters, { credentials }) => {
        const forgotten = await credentials.remove({ name: auditCredentials[parameters.source] }).then(() => true, () => false);
        return { source: parameters.source, forgotten };
      },
    }),
  ];
}
