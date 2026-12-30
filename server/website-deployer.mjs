/**
 * The only code here that can change a website at Cloudflare (ADR-025): build and deploy the newest
 * commit of the repository a site is connected to, and connect a Worker to its repository. Each is
 * one function with a fixed method, path and body. It uploads no code of its own, deletes nothing
 * and changes no domain, whatever the token would allow. The Audit's reader (packages/audit) stays
 * GET only and has a token of its own.
 */
import { readBody, readLimits } from "../packages/audit/src/http.mjs";
import { isCloudflareId } from "../packages/audit/src/cloudflare/client.mjs";
import { isBranchName } from "../packages/audit/src/github/client.mjs";

const base = "https://api.cloudflare.com/client/v4";
export const deployerCredential = "cloudflare-updates-token";
/** What the token needs, as Cloudflare's token page names it. */
export const deployerPermissions = Object.freeze({ scripts: "Account · Workers Scripts · Read", builds: "Account · Workers Builds Configuration · Edit", pages: "Account · Cloudflare Pages · Edit" });

const sitePattern = /^(worker|pages):([0-9a-f]{32}):([A-Za-z0-9_-]{1,64})$/;
/** `worker:<account>:<name>` in its parts, or null. */
export function siteParts(site) {
  const match = sitePattern.exec(String(site ?? ""));
  return match && { kind: match[1], account: match[2], name: match[3] };
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const numeral = /^\d{1,15}$/;
const folderPattern = /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}){0,4})?$/;
/** The commands a connected Worker is built with, by the tool its config is for and the project's package manager. */
const deployCommands = Object.freeze({ wrangler: "npx wrangler deploy", cf: "npx cf deploy" });
/** Cloudflare wants one for other branches too, though BoxPilot leaves building those off. */
const previewCommands = Object.freeze({ wrangler: "npx wrangler versions upload", cf: "npx cf previews deploy" });
const buildCommands = Object.freeze({ none: "", npm: "npm run build", pnpm: "pnpm run build", yarn: "yarn run build", bun: "bun run build" });

/** @param {{ token: string, fetcher?: typeof fetch }} options */
export function createWebsiteDeployer({ token, fetcher = fetch }) {
  if (typeof token !== "string" || !/^\S{20,4096}$/.test(token)) throw new Error("No usable Cloudflare token");
  const scrub = (text) => String(text ?? "").split(token).join("[token]").replace(/\s+/g, " ").trim().slice(0, 300);

  /** @returns {Promise<{ ok: boolean, status: number, code: number | null, message: string | null, denied: boolean, result?: any, info?: any }>} */
  async function ask(method, path, { query = {}, body = null } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    const form = body instanceof FormData;
    let response;
    let data = null;
    try {
      response = await fetcher(url.toString(), {
        method, redirect: "error", signal: AbortSignal.timeout(readLimits.timeoutMs),
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, ...(body && !form ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
      });
      const text = await readBody(response, readLimits.bodyBytes);
      try { data = JSON.parse(text); } catch { data = null; }
    } catch (error) {
      return { ok: false, status: 0, code: null, denied: false, message: scrub(`Cloudflare could not be reached: ${error?.cause?.code ?? error?.message ?? "network error"}`) };
    }
    const first = (Array.isArray(data?.errors) ? data.errors : []).find((entry) => entry && typeof entry === "object") ?? null;
    const ok = response.ok && data?.success === true;
    return { ok, status: response.status, code: Number.isInteger(first?.code) ? first.code : null, denied: response.status === 401 || response.status === 403, message: ok ? null : scrub(`Cloudflare answered HTTP ${response.status}${first?.message ? `: ${first.message}` : ""}`), result: data?.result, info: data?.result_info ?? null };
  }
  const account = (id) => { if (!isCloudflareId(id)) throw new Error("Refused: not a Cloudflare account"); return `/accounts/${id}`; };
  const worker = (id, tag) => { if (!isCloudflareId(tag)) throw new Error("Refused: not a Worker's tag"); return `${account(id)}/builds/workers/${tag}`; };
  const project = (id, name) => { if (typeof name !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(name)) throw new Error("Refused: not a Pages project's name"); return `${account(id)}/pages/projects/${name}`; };
  const branched = (branch) => { if (!isBranchName(branch)) throw new Error("Refused: not a branch's name"); return branch; };
  const one = (id) => { if (!uuid.test(id)) throw new Error("Refused: not a deployment's id"); return id; };

  return {
    scrub,
    /** Cloudflare builds only for a person's own token, and only such a token is known at this address. */
    verify: () => ask("GET", "/user/tokens/verify"),
    accounts: () => ask("GET", "/accounts", { query: { per_page: 50 } }),
    /** The Workers of an account: a build is asked for by a Worker's tag, not its name. */
    workers: (id) => ask("GET", `${account(id)}/workers/scripts`),
    connection: (id, tag) => ask("GET", worker(id, tag)),
    build: (id, build) => ask("GET", `${account(id)}/builds/builds/${one(build)}`),
    buildTokens: (id) => ask("GET", `${account(id)}/builds/tokens`, { query: { per_page: 50 } }),
    pagesProject: (id, name) => ask("GET", project(id, name)),
    pagesDeployment: (id, name, deployment) => ask("GET", `${project(id, name)}/deployments/${one(deployment)}`),
    /** What Cloudflare reads of a repository before it is connected: its config, its Worker's name, its package manager. */
    repository(id, { owner, repo, branch, folder }) {
      if (!numeral.test(owner) || !numeral.test(repo) || !folderPattern.test(folder)) throw new Error("Refused: not a repository's numbers and folder");
      return ask("GET", `${account(id)}/builds/repos/github/${owner}/${repo}/config_autofill`, { query: { branch: branched(branch), ...(folder ? { root_directory: folder } : {}) } });
    },

    /** Builds the newest commit of the branch the Worker is connected to, and puts it live. */
    startBuild: (id, tag, branch) => ask("POST", `${worker(id, tag)}/builds`, { body: { branch: branched(branch) } }),
    startPages(id, name, branch) {
      const form = new FormData();
      form.set("branch", branched(branch));
      return ask("POST", `${project(id, name)}/deployments`, { body: form });
    },
    /**
     * Has Cloudflare build a Worker from its repository from now on. The commands come from the two lists above.
     * @param {string} id @param {{ tag: string, owner: { id: string, login: string }, repo: { id: string, name: string }, branch: string, folder: string, tool: string, builder: string, buildToken: string }} to
     */
    connect(id, { tag, owner, repo, branch, folder, tool, builder, buildToken }) {
      if (!Object.hasOwn(deployCommands, tool) || !Object.hasOwn(buildCommands, builder)) throw new Error("Refused: not one of the commands BoxPilot sets");
      if (!isCloudflareId(tag) || !numeral.test(owner.id) || !numeral.test(repo.id) || !folderPattern.test(folder)) throw new Error("Refused: not a Worker and a repository");
      const settings = { build_command: buildCommands[builder], deploy_command: deployCommands[tool], build_token_uuid: one(buildToken), root_directory: folder ? `/${folder}` : "/" };
      return ask("POST", `${account(id)}/builds/workers`, { body: {
        script_tag: tag, previews_enabled: false, production_settings: settings, previews_base_config: { ...settings, deploy_command: previewCommands[tool] },
        git_repository: { provider_type: "github", provider_account_id: owner.id, provider_account_name: owner.login, repo_id: repo.id, repo_name: repo.name, branch: branched(branch) },
      } });
    },
  };
}
