/**
 * Audit routes (M117, ADR-021), all the owner's: the results map the owner's whole Cloudflare
 * account and every repository, so an operator or a viewer reads none of it. Saving or forgetting a
 * token is an operation (audit.connect, high; audit.disconnect, medium), run through the operations
 * route like any other; these routes only read, start a run, and change the cadence.
 */
import { Router } from "express";

/** @param {{ audit: ReturnType<typeof import("../audit.mjs").createAuditService>, sources: ReturnType<typeof import("../source-updates.mjs").createSourceUpdates>, auth: any }} options */
export function createAuditRouter({ audit, sources, auth }) {
  const router = Router();
  const ownerOnly = auth.requireRole("owner");

  router.get("/account-audit", ownerOnly, async (_request, response) => {
    try {
      response.json(await audit.status());
    } catch (error) {
      response.status(500).json({ error: `The audit could not be read: ${error.message}`, code: "audit_failed" });
    }
  });

  router.get("/account-audit/report", ownerOnly, (request, response) => {
    const format = request.query.format ?? "markdown";
    if (format !== "markdown" && format !== "html") return response.status(400).json({ error: "format must be markdown or html", code: "invalid_format" });
    response.json({ report: audit.report(format) });
  });

  router.post("/account-audit/run", auth.requireCsrf, ownerOnly, (request, response) => {
    const answer = audit.runNow(request.boxpilotSession.owner.id);
    response.status(answer.started ? 202 : 409).json(answer);
  });

  router.put("/account-audit/settings", auth.requireCsrf, ownerOnly, (request, response) => {
    const body = request.body ?? {};
    const patch = {};
    if (Object.hasOwn(body, "enabled")) {
      if (typeof body.enabled !== "boolean") return response.status(400).json({ error: "enabled must be true or false", code: "invalid_setting" });
      patch.enabled = body.enabled;
    }
    if (Object.hasOwn(body, "everyHours")) {
      if (!Number.isInteger(body.everyHours)) return response.status(400).json({ error: "everyHours must be a whole number of hours", code: "invalid_setting" });
      patch.everyHours = body.everyHours;
    }
    if (Object.hasOwn(body, "githubRepos")) {
      if (!Array.isArray(body.githubRepos)) return response.status(400).json({ error: "githubRepos must be a list of owner/repository names", code: "invalid_setting" });
      patch.githubRepos = body.githubRepos;
    }
    return response.json(audit.setSettings(patch, request.boxpilotSession.owner.id));
  });

  // What a repository under Updates still needs, as text and links to GitHub's own pages.
  router.get("/account-audit/updates/setup", ownerOnly, (request, response) => {
    const setup = sources.setup(String(request.query.repository ?? ""));
    if (!setup) return response.status(404).json({ error: "BoxPilot has not read that repository", code: "repository_unknown" });
    return response.json({ setup });
  });

  router.get("/account-audit/updates/script", ownerOnly, (_request, response) => response.json({ script: sources.script() }));

  // Which repository each website is built from. Several at a time, saved together or not at all.
  router.put("/account-audit/updates/sites", auth.requireCsrf, ownerOnly, (request, response) => {
    const choices = request.body?.sites;
    const nameOrNone = (value) => value === undefined || value === null || (typeof value === "string" && value.length <= 300);
    const isChoice = (value) => value !== null && typeof value === "object" && typeof value.site === "string" && Object.hasOwn(value, "repository") && nameOrNone(value.repository) && nameOrNone(value.folder);
    if (!Array.isArray(choices) || !choices.length || choices.length > 200 || !choices.every(isChoice) || !sources.link(choices.map(({ site, repository, folder }) => ({ site, repository: repository ?? null, folder: folder ?? null })), request.boxpilotSession.owner.id)) return response.status(400).json({ error: "Choose a website from the list and one of your repositories", code: "invalid_link" });
    return response.json({ saved: true });
  });

  return router;
}
