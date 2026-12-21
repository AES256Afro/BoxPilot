/**
 * Site traffic routes, all the owner's: the figures map every domain on the Cloudflare account. The
 * read itself is the internal operation traffic.collect; these routes show what was read, start a
 * read now, and change the cadence.
 */
import { Router } from "express";
import { maxOwnAddresses, ownAddress } from "../site-traffic.mjs";

/** @param {{ siteTraffic: ReturnType<typeof import("../site-traffic.mjs").createSiteTrafficService>, auth: any }} options */
export function createSiteTrafficRouter({ siteTraffic, auth }) {
  const router = Router();
  const ownerOnly = auth.requireRole("owner");

  router.get("/site-traffic", ownerOnly, (_request, response) => {
    try {
      response.json(siteTraffic.status());
    } catch (error) {
      response.status(500).json({ error: `Site traffic could not be read: ${error.message}`, code: "traffic_failed" });
    }
  });

  router.post("/site-traffic/run", auth.requireCsrf, ownerOnly, (request, response) => {
    const answer = siteTraffic.runNow(request.boxpilotSession.owner.id);
    response.status(answer.started ? 202 : 409).json(answer);
  });

  router.put("/site-traffic/settings", auth.requireCsrf, ownerOnly, (request, response) => {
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
    if (Object.hasOwn(body, "ownAddresses")) {
      const list = body.ownAddresses;
      if (!Array.isArray(list) || list.length > maxOwnAddresses) return response.status(400).json({ error: `ownAddresses must be a list of at most ${maxOwnAddresses} addresses`, code: "invalid_setting" });
      const wrong = list.find((entry) => typeof entry !== "string" || !ownAddress(entry));
      if (wrong !== undefined) return response.status(400).json({ error: `${String(wrong).slice(0, 60)} is not one IP address (a range cannot be matched)`, code: "invalid_setting" });
      patch.ownAddresses = list;
    }
    return response.json(siteTraffic.setSettings(patch, request.boxpilotSession.owner.id));
  });

  return router;
}
