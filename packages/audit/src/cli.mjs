#!/usr/bin/env node
/**
 * The audit on its own, on any computer with Node 24 (Linux, macOS, Windows): no BoxPilot needed.
 * Tokens come from the environment or from a file, never from the command line, where other
 * accounts on the machine could read them in the process list.
 *
 *   BOXPILOT_AUDIT_CLOUDFLARE_TOKEN=... node packages/audit/src/cli.mjs
 *   node packages/audit/src/cli.mjs --cloudflare-token-file ~/.cf-audit --json --out run.json
 *
 * Exit status: 0 nothing high or critical, 1 high or critical findings, 2 a source could not be read
 * or the command was wrong.
 */
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { cloudflareReadPermissions, cloudflareTokenPage } from "./cloudflare/client.mjs";
import { githubReadPermissions, githubTokenPage } from "./github/client.mjs";
import { googleReadRole, googleServiceAccountsPage } from "./google/client.mjs";
import { renderHtml, renderMarkdown } from "./report.mjs";
import { runAudit } from "./run.mjs";

const usage = `Usage: boxpilot-audit [options]

Reads Cloudflare and GitHub with read-only tokens and reports what needs fixing. Changes nothing.

Tokens (never as arguments):
  BOXPILOT_AUDIT_CLOUDFLARE_TOKEN   or --cloudflare-token-file <file>
  BOXPILOT_AUDIT_GITHUB_TOKEN       or --github-token-file <file>
  BOXPILOT_AUDIT_GOOGLE_KEY_FILE    or --google-key-file <file>   a Google Cloud service account's
                                    JSON key: each committed Google API key is looked up with
                                    Google to say whether it is yours (needs the GitHub token)

Options:
  --repos <owner/name,...>   only these GitHub repositories
  --previous <run.json>      compare with an earlier run (made with --json)
  --json                     print the run as JSON instead of Markdown
  --html                     print one self-contained HTML page instead (open it in a browser)
  --out <file>               write to a file instead of the screen
  --permissions              list the read permissions each token needs, and where to make it
  --help
`;

async function tokenFrom(file, variable) {
  if (file) return (await readFile(file, "utf8")).trim();
  const value = process.env[variable];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, fetcher = fetch } = {}) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, options: {
      "cloudflare-token-file": { type: "string" }, "github-token-file": { type: "string" }, "google-key-file": { type: "string" }, repos: { type: "string" },
      previous: { type: "string" }, json: { type: "boolean" }, html: { type: "boolean" }, out: { type: "string" }, permissions: { type: "boolean" }, help: { type: "boolean" },
    } });
  } catch (error) {
    stderr.write(`${error.message}\n\n${usage}`);
    return 2;
  }
  const options = parsed.values;
  if (options.help) { stdout.write(usage); return 0; }
  if (options.permissions) {
    stdout.write(`Cloudflare: make a Custom Token at ${cloudflareTokenPage}\n${cloudflareReadPermissions.map((line) => `  ${line}`).join("\n")}\n\nGitHub: make a fine-grained token at ${githubTokenPage}\n${githubReadPermissions.map((line) => `  ${line}`).join("\n")}\n\nGoogle Cloud (optional): make a service account at ${googleServiceAccountsPage}, give it ${googleReadRole} on each project that has API keys, and make a JSON key for it\n`);
    return 0;
  }
  const cloudflareToken = await tokenFrom(options["cloudflare-token-file"], "BOXPILOT_AUDIT_CLOUDFLARE_TOKEN");
  const githubToken = await tokenFrom(options["github-token-file"], "BOXPILOT_AUDIT_GITHUB_TOKEN");
  if (!cloudflareToken && !githubToken) {
    stderr.write(`No token given.\n\n${usage}`);
    return 2;
  }
  const googleKeyFile = options["google-key-file"] ?? process.env.BOXPILOT_AUDIT_GOOGLE_KEY_FILE ?? null;
  const googleAccount = googleKeyFile ? await readFile(googleKeyFile, "utf8") : null;
  const previous = options.previous ? JSON.parse(await readFile(options.previous, "utf8")) : null;
  const run = await runAudit({ cloudflareToken, githubToken, githubRepos: options.repos ? options.repos.split(",").map((name) => name.trim()).filter(Boolean) : null, googleAccount, fetcher });
  const text = options.json ? `${JSON.stringify(run, null, 2)}\n` : options.html ? renderHtml(run, { previous }) : renderMarkdown(run, { previous });
  if (options.out) await writeFile(options.out, text, { mode: 0o600 });
  else stdout.write(text);
  if (Object.values(run.sources).some((source) => !source.ok)) return 2;
  return run.counts.critical + run.counts.high > 0 ? 1 : 0;
}

// An npm bin link runs this file through a symlink (or a .cmd shim on Windows), so compare real paths.
const invokedDirectly = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
})();
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }, (error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 2; });
}
