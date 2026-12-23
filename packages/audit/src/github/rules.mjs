/**
 * The GitHub checks over one snapshot from collectGithub: open dependency vulnerabilities with the
 * version that fixes each, committed secrets, code scanning alerts, the security features that
 * should be on, and the audit token itself (it must not be able to change anything).
 */
import { result } from "../findings.mjs";
import { githubTokenPage, githubWriteScopes } from "./client.mjs";
import { secretFix } from "./secret-fixes.mjs";
import { triageSecret } from "./secret-triage.mjs";
import { googleIamPage } from "../google/client.mjs";

const source = "github";
const day = 86_400_000;
const severityOf = (value) => ({ critical: "critical", high: "high", medium: "medium", moderate: "medium", low: "low", error: "high", warning: "medium", note: "low" })[String(value ?? "").toLowerCase()] ?? "medium";

function tokenChecks(token, now) {
  const subject = { kind: "audit-token", name: `GitHub token (${token.login ?? "unknown"})` };
  const out = [];
  if (token.kind === "classic") {
    const writes = (token.scopes ?? []).filter((scope) => githubWriteScopes.includes(scope));
    out.push(writes.length
      ? result({ source, check: "audit-token-read-only", subject, status: "fail", severity: "critical", title: "The GitHub audit token can only read", problem: "The GitHub audit token can change your repositories", detail: `It is a classic token with ${writes.join(", ")}: it can change your repositories. Classic tokens cannot read private alerts without repo, which can write.`, fix: { summary: "Make a fine-grained token with Read permissions only, save it, and delete this one.", link: githubTokenPage } })
      : result({ source, check: "audit-token-read-only", subject, status: "pass", title: "The GitHub audit token can only read", detail: "A classic token with no write scopes (it reads public repositories only)." }));
  } else {
    out.push(result({ source, check: "audit-token-read-only", subject, status: "unknown", title: "The GitHub audit token can only read", detail: "GitHub does not tell a fine-grained token's permissions to the token itself. When you made it, every permission should have been Read." }));
  }
  const left = token.expiresOn ? Math.floor((Date.parse(token.expiresOn) - now.getTime()) / day) : null;
  if (left === null) out.push(result({ source, check: "audit-token-expiry", subject, status: "fail", severity: "low", title: "The GitHub audit token has an expiry date", problem: "The GitHub audit token never expires", detail: "It never expires.", fix: { summary: "Make a new token with an expiry date (up to a year).", link: githubTokenPage } }));
  else if (left <= 14) out.push(result({ source, check: "audit-token-expiry", subject, status: "fail", severity: left <= 3 ? "high" : "medium", title: "The GitHub audit token has an expiry date", problem: `The GitHub audit token expires in ${left} days`, detail: `It expires in ${left} days; the GitHub audit stops then.`, fix: { summary: "Regenerate the token and save it in BoxPilot.", link: "https://github.com/settings/personal-access-tokens" } }));
  else out.push(result({ source, check: "audit-token-expiry", subject, status: "pass", title: "The GitHub audit token has an expiry date", detail: `Expires ${token.expiresOn.slice(0, 10)}.` }));
  return out;
}

const unread = (repo, check, title, part, permission) => result({ source, check, subject: { kind: "repository", name: repo.name }, status: part?.denied ? "unavailable" : "unknown", title, detail: part?.denied ? `The token needs ${permission} on ${repo.name}.` : `Not read: ${part?.message ?? "no answer"}.` });

/** @param {any} repo @param {string | null} login the audit token's user */
function repoChecks(repo, login) {
  const out = [];
  const subject = { kind: "repository", name: repo.name };
  const settingsLink = `https://github.com/${repo.name}/settings/security_analysis`;

  if (!repo.dependabotOn?.ok) out.push(unread(repo, "dependabot-on", "Dependabot alerts are on", repo.dependabotOn, "Administration · Read"));
  else out.push(repo.dependabotOn.value ? result({ source, check: "dependabot-on", subject, status: "pass", title: "Dependabot alerts are on" }) : result({ source, check: "dependabot-on", subject, status: "fail", severity: "medium", title: "Dependabot alerts are on", problem: "Dependabot alerts are off", detail: "GitHub is not told to watch this repository's dependencies for known vulnerabilities.", fix: { summary: "Turn on Dependabot alerts (and security updates).", steps: ["Settings, Code security: Dependabot alerts, Enable."], link: settingsLink } }));

  if (repo.settings?.ok) {
    const { secretScanning, pushProtection } = repo.settings.value;
    if (secretScanning !== null) out.push(secretScanning === "enabled" ? result({ source, check: "secret-scanning-on", subject, status: "pass", title: "Secret scanning is on" }) : result({ source, check: "secret-scanning-on", subject, status: "fail", severity: repo.private ? "low" : "medium", title: "Secret scanning is on", problem: "Secret scanning is off", detail: "Committed keys and tokens are not reported.", fix: { summary: "Turn on secret scanning.", link: settingsLink } }));
    if (pushProtection !== null) out.push(pushProtection === "enabled" ? result({ source, check: "push-protection-on", subject, status: "pass", title: "Push protection is on" }) : result({ source, check: "push-protection-on", subject, status: "fail", severity: "low", title: "Push protection is on", problem: "Push protection is off", detail: "A push that contains a key is not stopped.", fix: { summary: "Turn on push protection.", link: settingsLink } }));
  }

  if (!repo.dependabot?.ok) out.push(unread(repo, "dependency-alert", "No open dependency vulnerabilities", repo.dependabot, "Dependabot alerts · Read"));
  else {
    for (const alert of repo.dependabot.value) {
      const id = alert.cve ?? alert.ghsa ?? `#${alert.number}`;
      out.push(result({
        source, check: "dependency-alert", subject: { kind: "dependency-alert", name: `${alert.package} ${id}`, id: String(alert.number), parent: repo.name },
        status: "fail", severity: severityOf(alert.severity),
        // Advisories often start with the package's own name already ("Pillow: Heap overflow...").
        title: (alert.summary ?? "").toLowerCase().startsWith(`${String(alert.package).toLowerCase()}:`) ? alert.summary : `${alert.package}: ${alert.summary ?? id}`,
        detail: `${id} in ${alert.ecosystem ?? "a"} package ${alert.package} (${alert.vulnerableRange ?? "affected versions"}), ${alert.manifest ?? "manifest unknown"}${alert.scope === "development" ? ", development only" : ""}.`,
        fix: alert.patched
          ? { summary: `Update ${alert.package} to ${alert.patched} or later in ${alert.manifest ?? "the manifest"}.`, steps: [`Raise ${alert.package} to ${alert.patched}, regenerate the lock file, run the tests.`, "Or merge Dependabot's pull request if it opened one."], link: alert.url ?? undefined, links: [{ label: "Dependabot's open pull requests", url: `https://github.com/${repo.name}/pulls?q=is%3Apr+is%3Aopen+author%3Aapp%2Fdependabot` }] }
          : { summary: `No fixed version of ${alert.package} yet: remove it, replace it, or check whether the vulnerable code is reached.`, link: alert.url ?? undefined },
        evidence: { cve: alert.cve, ghsa: alert.ghsa, package: alert.package, ecosystem: alert.ecosystem, patched: alert.patched, manifest: alert.manifest },
      }));
    }
  }

  if (!repo.secrets?.ok) out.push(unread(repo, "secret-alert", "No committed secrets are open", repo.secrets, "Secret scanning alerts · Read"));
  else {
    // Whose commit it was says something only in a person's own repository: in an organization's,
    // every member's commit is "someone else's".
    const owner = login && repo.name.split("/")[0].toLowerCase() === login.toLowerCase() ? login : null;
    for (const alert of repo.secrets.value) {
      const triage = triageSecret(alert, { owner, fork: repo.fork });
      const where = triage.places.length ? ` Found in ${triage.places.slice(0, 3).join(", ")}${triage.places.length > 3 ? ` and ${triage.places.length - 3} more` : ""}.` : "";
      const seen = `${alert.publiclyLeaked ? "Found in public. " : ""}${alert.validity === "active" ? "GitHub checked it: it still works. " : alert.validity === "inactive" ? "GitHub reports it no longer works. " : ""}${alert.pushProtectionBypassed ? "Push protection was bypassed. " : ""}`.trim() || "A secret is in the repository's history.";
      const subject = { kind: "secret-alert", name: `${alert.type} #${alert.number}`, id: String(alert.number), parent: repo.name };
      const issuer = alert.issuer ?? null;
      const evidence = { triage: triage.verdict, reasons: triage.reasons, places: triage.places.slice(0, 10), addedBy: alert.addedBy ?? null, ...(issuer ? { issuer } : {}) };
      const closeAs = triage.resolution === "used_in_tests" ? "Used in tests" : "False positive";
      // Google's own answer settles it where it can; the file-based guess is for everything else.
      if (issuer?.answer === "yours") {
        const project = issuer.project ?? null;
        const credentials = `https://console.cloud.google.com/apis/credentials${project ? `?project=${encodeURIComponent(project)}` : ""}`;
        const fix = secretFix(alert.type, alert.url ?? undefined);
        out.push(result({
          source, check: "secret-alert", subject, status: "fail", severity: repo.private ? "high" : "critical",
          title: `${alert.type} committed to ${repo.name}`,
          problem: `Your Google API key is committed to ${repo.name}`,
          detail: `Google says this key is in your project ${project ?? "(number not given)"}.${where}`,
          fix: { ...fix, link: credentials, links: [{ label: `Google Cloud credentials for project ${project ?? ""}`.trim(), url: credentials }, ...fix.links.filter((link) => !link.url.startsWith("https://console.cloud.google.com/apis/credentials"))] },
          evidence,
        }));
        continue;
      }
      // A refusal is not an answer: Google says the same for a stranger's key and for one of the
      // owner's in a project the audit account was never given. It never makes a finding milder.
      const unseen = issuer?.answer === "other-project";
      if (unseen && triage.verdict === "unknown" && alert.validity !== "inactive" && !alert.publiclyLeaked) {
        out.push(result({
          source, check: "secret-alert", subject, status: "fail", severity: "medium",
          title: `${alert.type} committed to ${repo.name}`,
          problem: `${alert.type} in ${repo.name} is real, and may be yours`,
          detail: `Google knows this key but will not say whose it is: it is in a project the audit account has no access to, someone else's or one of yours.${where}`,
          fix: {
            summary: "Give the audit account the API Keys Viewer role in each Google Cloud project you own, then run the audit again. Close the alert only when the key is in none of them.",
            steps: ["Google Cloud, IAM: grant the audit account API Keys Viewer in every project of yours.", "Run the audit again: a key of yours is then named with its project.", "If it is still not yours, open the alert and close it as \"False positive\"."],
            ...(alert.url ? { link: alert.url } : {}),
            links: [{ label: "Google Cloud IAM, to give the audit account a project it is missing", url: googleIamPage }],
          },
          evidence,
        }));
        continue;
      }
      if (issuer && ["not-a-key", "not-found"].includes(issuer.answer)) {
        const words = {
          "not-a-key": { problem: `${alert.type} in ${repo.name} is not a real Google key`, detail: "Google could not decode it as an API key: it is an example or made-up value." },
          "not-found": { problem: `${alert.type} in ${repo.name} no longer exists`, detail: "Google has no key with this value: it was deleted, or never issued." },
        }[issuer.answer];
        out.push(result({
          source, check: "secret-alert", subject, status: "fail", severity: "low",
          title: `${alert.type} committed to ${repo.name}`,
          problem: words.problem,
          detail: `${words.detail}${where}`,
          fix: {
            summary: `Close the alert as "${closeAs}".`,
            steps: [`Open the alert and close it as "${closeAs}".`],
            ...(alert.url ? { link: alert.url } : {}),
            links: [],
          },
          evidence,
        }));
        continue;
      }
      const asked = issuer?.answer === "unknown" ? ` Google could not be asked: ${issuer.message ?? "no answer"}.` : unseen ? " Google knows the key, in a project the audit account has no access to: someone else's, or one of yours." : "";
      if (triage.verdict === "likely-false-positive") {
        out.push(result({
          source, check: "secret-alert", subject, status: "fail", severity: "low",
          title: `${alert.type} committed to ${repo.name}`,
          problem: `${alert.type} in ${repo.name} is probably not a live key`,
          detail: `Probably not a live key: ${triage.reasons.join("; ")}.${where}${asked}`,
          fix: {
            summary: `Look at it once, then close the alert as "${closeAs}". If it is a key of yours after all, rotate it instead.`,
            steps: [`Open the alert and check the file it names.`, `Close it as "${closeAs}".`],
            ...(alert.url ? { link: alert.url } : {}),
            links: secretFix(alert.type, undefined).links,
          },
          evidence,
        }));
        continue;
      }
      out.push(result({
        source, check: "secret-alert", subject,
        status: "fail", severity: alert.validity === "inactive" ? "medium" : repo.private ? "high" : "critical",
        title: `${alert.type} committed to ${repo.name}`,
        problem: alert.validity === "active" ? `A working ${alert.type} is committed to ${repo.name}` : `${alert.type} committed to ${repo.name}`,
        detail: `${seen}${where}${asked}`,
        fix: secretFix(alert.type, alert.url ?? undefined),
        evidence,
      }));
    }
  }

  if (!repo.code?.ok) out.push(unread(repo, "code-alert", "No open code scanning alerts", repo.code, "Code scanning alerts · Read"));
  else {
    for (const alert of repo.code.value) {
      out.push(result({ source, check: "code-alert", subject: { kind: "code-alert", name: `${alert.rule} #${alert.number}`, id: String(alert.number), parent: repo.name }, status: "fail", severity: severityOf(alert.severity), title: `${alert.description ?? alert.rule} in ${repo.name}`, detail: `${alert.tool ?? "Code scanning"}: ${alert.path ?? "location not given"}.`, fix: { summary: "Fix the code at the reported place, or dismiss the alert with a reason.", link: alert.url ?? undefined } }));
    }
  }
  return out;
}

export function githubChecks(snapshot, { now = new Date() } = {}) {
  if (!snapshot?.ok) {
    return [result({ source, check: "audit-token-active", subject: { kind: "audit-token", name: "GitHub token" }, status: "fail", severity: "high", title: "The GitHub audit token works", problem: "GitHub could not be read with the audit token", detail: snapshot?.message ?? "GitHub could not be read.", fix: { summary: "Make a new read-only fine-grained token and save it in BoxPilot.", link: githubTokenPage } })];
  }
  const out = [...tokenChecks(snapshot.token, now)];
  for (const repo of snapshot.repos) if (!repo.skipped) out.push(...repoChecks(repo, snapshot.token?.login ?? null));
  return out;
}

export function githubInventory(snapshot) {
  if (!snapshot?.ok) return null;
  const count = (part) => (part?.ok && !part.off && !part.none ? part.value.length : null);
  return {
    token: snapshot.token,
    truncated: snapshot.truncated,
    repos: snapshot.repos.map((repo) => ({
      name: repo.name, private: repo.private, archived: repo.archived, fork: repo.fork, pushedAt: repo.pushedAt, url: repo.url, skipped: repo.skipped ?? null,
      dependabotOn: repo.dependabotOn?.ok ? repo.dependabotOn.value : null,
      secretScanning: repo.settings?.ok ? repo.settings.value.secretScanning : null,
      pushProtection: repo.settings?.ok ? repo.settings.value.pushProtection : null,
      dependencyAlerts: count(repo.dependabot),
      secretAlerts: count(repo.secrets),
      codeAlerts: count(repo.code),
    })),
    requests: snapshot.requests?.length ?? 0,
  };
}
