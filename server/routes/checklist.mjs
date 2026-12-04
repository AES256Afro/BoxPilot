/**
 * GET /api/v1/setup/checklist — the Overview's "Set up your server" list, computed from
 * evidence the web process already has. Read-only; mounted at /api/v1 behind the session.
 *
 * Every role reads it. Two of its sources are operator reads (samba.inspect and
 * host.snapshot.inspect), and what reaches the page from them is whether shares are served and
 * the day the backup drive was last written - never a listing or a size - which is the summary
 * M29.4 keeps open to viewers. From app.backup.protection (M61) only how many apps have a backup
 * reaches it. The recovery-codes item is the caller's own account, and only the owner's.
 */
import { Router } from "express";
import { sendHelperFailure } from "../helper-errors.mjs";
import { buildChecklist, gatherChecklistEvidence } from "../setup-checklist.mjs";

export function createChecklistRouter({ state, helper, notifications, inventory, network, driveChecks = undefined, storage = null }) {
  const router = Router();
  router.get("/setup/checklist", async (request, response) => {
    const owner = request.boxpilotSession?.owner ?? null;
    let account = null;
    try { account = owner ? { role: owner.role ?? "owner", recoveryCodesRemaining: state.countRecoveryCodes(owner.id) } : null; } catch { account = null; }
    try {
      response.json(buildChecklist(await gatherChecklistEvidence({ state, helper, notifications, inventory, network, driveChecks, storage, account })));
    } catch (error) {
      if (!sendHelperFailure(response, error)) response.status(503).json({ error: error.message, code: "checklist_unavailable" });
    }
  });
  return router;
}
