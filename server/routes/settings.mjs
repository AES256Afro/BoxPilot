/**
 * Settings routes: notification target and the approval-mode toggle. Both changes
 * require the owner password, or the short window a password already opened on this session
 * (auth.checkPasswordOrElevation). Mounted at /api/v1 behind the session.
 */
import { Router } from "express";
import { createRateLimit, rateLimited } from "../rate-limit.mjs";
import { approvalModeOf, approvalModes, elevationTtlMs } from "../ops/risk.mjs";
import { normalizeDestination } from "../backup-destination.mjs";
import { cloudTarget } from "../backup-cloud.mjs";
import { healthCheckedAtKey, healthConditions, isNotice, noticeKinds } from "../health-alerts.mjs";
import { vpnProviders, vpnProtocols } from "../vpn-profile.mjs";
import { watchEntryFor } from "./access.mjs";
import { createNotificationHistory, failureSettledFor } from "../notification-history.mjs";
import { quietHoursKey, quietHoursProblem } from "../quiet-hours.mjs";
import { alertMutesSetting, muteChangeProblem, muteOf, mutesWith } from "../alert-mutes.mjs";
import { awaySheetFrom } from "../recovery-kit.mjs";

/**
 * @param {{ state: any, notifications: any, notificationHistory?: any, weeklyReport?: any, healthAlerts?: { checkNow: () => Promise<{ checkedAt: string | null, fresh: boolean }> } | null, familyStatus?: ReturnType<typeof import("../family-status.mjs").createFamilyStatus> | null, appAccess?: ReturnType<typeof import("../app-access.mjs").createAppAccess> | null, apiTokens?: ReturnType<typeof import("../api-tokens.mjs").createApiTokens> | null, auth: any }} options
 */
export function createSettingsRouter({ state, notifications, notificationHistory = createNotificationHistory({ store: state }), weeklyReport = null, healthAlerts = null, familyStatus = null, appAccess = null, apiTokens = null, auth }) {
  const router = Router();
  // Twelve sends a minute per account (M50): each is a request to the owner's notification target.
  const sendLimit = createRateLimit({ count: 12, perMs: 60_000 });

  // "Check again" (M88): one health round now, not a re-read of what the last one stored. A round
  // reads the box through the helper, may push to the owner's phone and wakes the afterRound
  // listeners, so operators and the owner may start one and a viewer may not (the role policy says
  // so first; this is belt and braces). It changes no setting, so it is declared ahead of the
  // owner-only gate below. The service starts at most one a minute for the whole box, counting from
  // each start, and never queues one: a press inside that minute answers with the last round's time.
  if (healthAlerts) {
    router.post("/settings/watch/check", auth.requireRole("owner", "operator"), auth.requireCsrf, async (_request, response) => {
      try {
        response.json(await healthAlerts.checkNow());
      } catch (error) {
        response.status(502).json({ error: `The check did not finish: ${error?.message ?? error}`, code: "health_check_failed" });
      }
    });
  }
  // Belt and braces with the policy middleware: only the owner changes settings, whatever the path casing.
  router.use("/settings", (request, response, next) => (["GET", "HEAD", "OPTIONS"].includes(request.method) ? next() : auth.requireRole("owner")(request, response, next)));

  async function ownerWithPassword(request, response, message) {
    const owner = state.findOwnerById(request.boxpilotSession.owner.id);
    const verdict = await auth.checkPasswordOrElevation(request, owner, request.body?.password);
    if (verdict.blocked) { auth.rejectThrottled(response, verdict); return null; }
    if (!verdict.ok) {
      response.status(401).json({ error: message, code: "reauthentication_required" });
      return null;
    }
    return owner;
  }

  // The family status page (M63): the owner's, as every box-level setting is (ADR-003). What the
  // page shows changes with one click; making a link asks for the password, as a notification target
  // does, because it opens a page that needs no sign-in. Turning it off asks for nothing.
  if (familyStatus) {
    router.get("/settings/family-status", auth.requireRole("owner"), async (_request, response) => {
      response.json(await familyStatus.ownerView());
    });
    router.put("/settings/family-status", async (request, response) => {
      try {
        familyStatus.configure({ title: request.body?.title, apps: request.body?.apps }, request.boxpilotSession.owner.id);
      } catch (error) {
        return response.status(error?.status === 400 ? 400 : 500).json({ error: error?.message ?? String(error) });
      }
      response.json(await familyStatus.ownerView());
    });
    router.post("/settings/family-status/link", async (request, response) => {
      const owner = await ownerWithPassword(request, response, "Making the family link needs your password");
      if (!owner) return;
      const { key } = familyStatus.makeLink(owner.id);
      response.status(201).json({ key, ...(await familyStatus.ownerView()) });
    });
    router.delete("/settings/family-status/link", async (request, response) => {
      familyStatus.removeLink(request.boxpilotSession.owner.id);
      response.json(await familyStatus.ownerView());
    });
  }

  // Read-only API tokens (M64): the owner's. Making one asks for the password, as the family link
  // does, because the key reads the server's figures with no sign-in; revoking one asks for nothing.
  if (apiTokens) {
    router.get("/settings/api-tokens", auth.requireRole("owner"), (_request, response) => {
      response.json({ tokens: apiTokens.list() });
    });
    router.post("/settings/api-tokens", async (request, response) => {
      const owner = await ownerWithPassword(request, response, "Making an API token needs your password");
      if (!owner) return;
      try {
        const { token, secret } = apiTokens.create({ name: request.body?.name, createdBy: owner.id });
        response.status(201).json({ token, secret, tokens: apiTokens.list() });
      } catch (error) {
        response.status(400).json({ error: error?.message ?? String(error) });
      }
    });
    router.delete("/settings/api-tokens/:id", (request, response) => {
      try {
        apiTokens.revoke({ id: request.params.id, actorId: request.boxpilotSession.owner.id });
        response.json({ tokens: apiTokens.list() });
      } catch (error) {
        response.status(404).json({ error: error?.message ?? String(error) });
      }
    });
  }

  // Who uses which app (M63): the owner's, with the people and sign-in clients to choose from. Which
  // apps are installed the page reads from the catalog, as every page does.
  if (appAccess) {
    router.get("/settings/app-access", auth.requireRole("owner"), (_request, response) => {
      response.json({
        rules: appAccess.rules(),
        people: state.listOwners().map((person) => ({ id: person.id, username: person.username, role: person.role })),
        clients: state.listOidcClients().map((client) => ({ id: client.id, name: client.name })),
      });
    });
    router.put("/settings/app-access", (request, response) => {
      try {
        response.json({ rules: appAccess.set({ appId: request.body?.appId, people: request.body?.people, clients: request.body?.clients }, request.boxpilotSession.owner.id) });
      } catch (error) {
        response.status(error?.status === 400 ? 400 : 500).json({ error: error?.message ?? String(error) });
      }
    });
  }

  // Failed-job push notifications (M8.4): where alerts go.
  router.get("/settings/notifications", (request, response) => {
    const described = notifications.describe();
    // Where alerts go is the owner's to see (M29.4): an ntfy topic on a shared server, or a webhook
    // URL, works like a password - whoever knows it can read the alerts or send fake ones. Everyone
    // else learns whether a target is set, and of what kind, which is all the Overview needs. A
    // Matrix room (M63) is where too, and so is the second target.
    const unseen = (view) => ({ ...view, url: null, topic: null, ...("room" in view ? { room: null } : {}) });
    if ((request.boxpilotSession?.owner?.role ?? "disabled") !== "owner") return response.json({ ...unseen(described), ...(described.second ? { second: unseen(described.second) } : {}) });
    response.json(described);
  });

  /** An entry's words as this caller may read them (M29.4); access.mjs holds the rule, which the assistant shares. */
  const scheduleOwner = (id) => state.getSchedule?.(id)?.createdBy ?? null;
  const titleFor = (request, key, entry, label) => watchEntryFor(request, key, entry, label, scheduleOwner).title;

  // What BoxPilot watches for on its own, and which conditions are live right now. The active set is
  // the health-alert watcher's own persisted state, grouped back to its condition families.
  router.get("/settings/watch", (request, response) => {
    const active = state.getSetting("healthAlertsState", {}) ?? {};
    const mutes = state.getSetting(alertMutesSetting, {}) ?? {};
    const at = new Date();
    const byFamily = {};
    const notices = [];
    for (const [key, entry] of Object.entries(active)) {
      if (!entry) continue;
      const family = key.split(":")[0];
      // News that reached no one - a release, a new sign-in, an interrupted job, the weekly report -
      // is not a condition to watch, but it is counted with the ones that could not be told.
      if (isNotice(key)) { notices.push({ key: family, label: noticeKinds[family], title: titleFor(request, key, entry, noticeKinds[family]), since: entry.since ?? null, announced: false }); continue; }
      // A condition that is live but was never announced - because no notification target is set -
      // is still live. Hiding it here as well meant a drive that dropped off USB was known to
      // BoxPilot and shown to nobody, on any page, until the owner happened to read a folder.
      (byFamily[family] ??= []).push({ title: titleFor(request, key, entry, healthConditions[family] ?? family), since: entry.since ?? null, announced: entry.notified !== false, muted: Boolean(muteOf(mutes, key, at)) });
    }
    const conditions = Object.entries(healthConditions).map(([key, label]) => {
      const muted = muteOf(mutes, key, at);
      return { key, label, active: Boolean(byFamily[key]?.length), details: byFamily[key] ?? [], enabled: !muted?.off, snoozedUntil: muted?.until ?? null };
    });
    // Not told because the owner asked for quiet is not "could not tell anyone".
    const live = Object.values(byFamily).flat().filter((detail) => !detail.muted);
    // What BoxPilot knew and could not tell anyone (M27.2): the Overview's one-line count.
    // When the last health round finished (M88), so the page can say how fresh this is.
    const checkedAt = state.getSetting(healthCheckedAtKey, null);
    response.json({ targetConfigured: notifications.describe().configured === true, activeCount: live.length, unannouncedCount: live.filter((detail) => !detail.announced).length + notices.length, conditions, notices, checkedAt: typeof checkedAt === "string" ? checkedAt : null });
  });

  /**
   * The notification centre (M36): what BoxPilot said lately - conditions raised (and whether they
   * have cleared), news, failed jobs pushed - with when, and whether the target took it. Read-only
   * apart from "mark seen", which is the caller's own. Every role reads it, with the words cut back
   * as the watch list cuts them (M29.4): another account's job, schedule or sign-in is its kind only.
   */
  const labelFor = (family) => healthConditions[family] ?? noticeKinds[family] ?? (family === "job.failed" ? "A job failed" : family === "approval.waiting" ? "A job waited for approval" : family);
  function historyEntryFor(request, entry, live, settledFor) {
    const family = String(entry.key).split(":")[0];
    let visible;
    if (entry.kind === "job" || entry.kind === "approval") {
      // A failed job's push, or an approval's (M25.2): the owner's, and the job's own creator's.
      // Several approvals said at once name no one job, so they are the owner's alone.
      const jobId = String(entry.key).includes(":") ? String(entry.key).slice(String(entry.key).indexOf(":") + 1) : null;
      const job = jobId ? state.getJob?.(jobId) : null;
      const theirs = request.boxpilotSession?.owner?.role === "owner" || (job && job.createdBy === request.boxpilotSession?.owner?.id);
      visible = theirs ? { title: entry.title, key: entry.key, full: true } : { title: labelFor(family), key: family, full: false };
    } else {
      visible = watchEntryFor(request, entry.key, entry, labelFor(family), scheduleOwner);
    }
    // Cut by whether the caller may read it, not by whether the key got shorter: the weekly report's
    // key has no subject to cut, and its words were handed to every role (sweep 3).
    const masked = !visible.full;
    return {
      id: entry.id, kind: entry.kind, key: visible.key, family, title: visible.title, message: masked ? null : entry.message ?? null,
      at: entry.at, delivered: entry.delivered === true, reason: entry.reason ?? null, deliveredAt: entry.deliveredAt ?? null,
      resolvedAt: entry.resolvedAt ?? null, live: entry.kind === "alert" && !entry.resolvedAt && Object.hasOwn(live, entry.key),
      // A failure or a cut-off job that was since dealt with (M88): dismissed, run again, cancelled, or
      // the same work on the same subject completed later. Only those two families carry it; a yes
      // or no about the job says nothing the masked words above do not.
      ...(family === "job.failed" || family === "job.interrupted" ? { settled: settledFor(entry) } : {}),
    };
  }

  if (notificationHistory) {
    router.get("/notifications", (request, response) => {
      const self = request.boxpilotSession.owner.id;
      const live = state.getSetting("healthAlertsState", {}) ?? {};
      const settledFor = failureSettledFor(state);
      const entries = notificationHistory.list().map((entry) => historyEntryFor(request, entry, live, settledFor));
      const seenAt = notificationHistory.seenAt(self);
      response.json({ entries, seenAt, unseen: entries.filter((entry) => !seenAt || entry.at > seenAt).length, targetConfigured: notifications.describe().configured === true });
    });

    // The only change here, and the caller's own: everything said until now stops counting as new.
    router.post("/notifications/seen", auth.requireCsrf, (request, response) => {
      // `{ upTo }` (M88): when the caller read the list it is closing, so what arrived since stays unseen.
      response.json({ seenAt: notificationHistory.markSeen(request.boxpilotSession.owner.id, request.body?.upTo ?? null) });
    });
  }

  // The weekly self-report (M30.4): whether it is on, when it goes, and how the last one went.
  if (weeklyReport) {
    router.get("/settings/weekly-report", (_request, response) => {
      response.json(weeklyReport.status());
    });

    // The words it would send now. Owner only: it names every account's jobs and failures, which
    // an operator or viewer cannot list for themselves.
    router.get("/settings/weekly-report/preview", auth.requireRole("owner"), async (_request, response) => {
      try {
        response.json(await weeklyReport.preview());
      } catch (error) {
        response.status(500).json({ error: `Could not put the report together: ${error.message}`, code: "report_failed" });
      }
    });

    router.put("/settings/weekly-report", auth.requireCsrf, (request, response) => {
      if (typeof request.body?.enabled !== "boolean") return response.status(400).json({ error: "enabled must be true or false", code: "invalid_setting" });
      return response.json(weeklyReport.setEnabled(request.body.enabled, { updatedBy: request.boxpilotSession.owner.id }));
    });

    router.post("/settings/weekly-report/send", auth.requireCsrf, rateLimited(sendLimit, "weekly-report", { message: "The report was sent several times just now; wait a minute" }), async (request, response) => {
      try {
        response.json(await weeklyReport.sendNow({ actorId: request.boxpilotSession.owner.id }));
      } catch (error) {
        response.status(502).json({ error: error.message, code: "notification_test_failed" });
      }
    });
  }

  router.put("/settings/notifications", auth.requireCsrf, async (request, response) => {
    const owner = await ownerWithPassword(request, response, "Owner password required to change the notification target");
    if (!owner) return;
    try {
      notifications.setTarget(request.body?.target ?? null, { updatedBy: owner.id, slot: request.body?.slot ?? "first" });
      response.json(notifications.describe());
    } catch (error) {
      response.status(400).json({ error: error.message, code: "invalid_setting" });
    }
  });

  // A test names the target it is for (M63); without one it goes to every target.
  router.post("/settings/notifications/test", auth.requireCsrf, rateLimited(sendLimit, "notification-test", { message: "Several test notifications went out just now; wait a minute" }), async (request, response) => {
    const slot = request.body?.slot ?? null;
    if (slot !== null && slot !== "first" && slot !== "second") return response.status(400).json({ error: "slot must be first or second", code: "invalid_setting" });
    try {
      response.json(await notifications.send({ title: "BoxPilot test notification", message: "Notifications are working. Failed jobs, new releases, health alerts (disk space, SMART, UPS, failed services) and the weekly report arrive like this." }, { immediate: true, slot }));
    } catch (error) {
      response.status(502).json({ error: error.message, code: "notification_test_failed" });
    }
  });

  // The weekly read of a drive that sleeps through every check (M36): the storage scan leaves a
  // sleeping disk alone, so one that is always asleep could go months unread. With this on, a disk
  // last read awake more than a week ago is read once even though that spins it up. Waking a drive
  // is the owner's call; anyone may see whether it is on.
  router.get("/settings/storage-wake", (_request, response) => {
    response.json({ enabled: state.getSetting("storageWeeklyWake", null)?.enabled === true });
  });

  router.put("/settings/storage-wake", auth.requireCsrf, (request, response) => {
    if (typeof request.body?.enabled !== "boolean") return response.status(400).json({ error: "enabled must be true or false", code: "invalid_setting" });
    const owner = request.boxpilotSession.owner;
    state.setSetting("storageWeeklyWake", { enabled: request.body.enabled }, { updatedBy: owner.id });
    state.recordAudit?.("settings.storage-wake.changed", { actorId: owner.id, subjectId: owner.id, details: { enabled: request.body.enabled } });
    return response.json({ enabled: request.body.enabled });
  });

  /*
   * The recovery kit (M61): when the owner last downloaded or printed it, which Setup's "Protect
   * this server" reads, and the "if I'm not around" sheet printed as its first page. The owner's,
   * as the kit is: the sheet names people.
   */
  router.put("/settings/recovery-kit", auth.requireCsrf, auth.requireRole("owner"), (request, response) => {
    const how = request.body?.how;
    if (how !== "download" && how !== "print") return response.status(400).json({ error: "how is download or print", code: "invalid_setting" });
    const self = request.boxpilotSession.owner.id;
    const saved = { savedAt: new Date().toISOString(), how, by: self };
    state.setSetting("recoveryKitSaved", saved, { updatedBy: self });
    state.recordAudit("settings.recovery-kit.saved", { actorId: self, subjectId: self, details: { how } });
    return response.json(saved);
  });

  router.get("/settings/away-sheet", auth.requireRole("owner"), (_request, response) => {
    const sheet = state.getSetting("awaySheet", null);
    response.json({ contact: typeof sheet?.contact === "string" ? sheet.contact : "", notes: typeof sheet?.notes === "string" ? sheet.notes : "", updatedAt: typeof sheet?.updatedAt === "string" ? sheet.updatedAt : null });
  });

  router.put("/settings/away-sheet", auth.requireCsrf, auth.requireRole("owner"), (request, response) => {
    const read = awaySheetFrom(request.body);
    if ("error" in read) return response.status(400).json({ error: read.error, code: "invalid_setting" });
    const self = request.boxpilotSession.owner.id;
    const sheet = { ...read.value, updatedAt: new Date().toISOString() };
    state.setSetting("awaySheet", sheet, { updatedBy: self });
    state.recordAudit("settings.away-sheet.changed", { actorId: self, subjectId: self });
    return response.json(sheet);
  });

  // Quiet hours for pushes (M36): when they wait, and how many are waiting for the summary.
  // A switch per condition and a snooze (M60): the owner's, since it decides what anyone is told.
  router.put("/settings/watch/:key", auth.requireCsrf, auth.requireRole("owner"), (request, response) => {
    const family = request.params.key;
    if (!Object.hasOwn(healthConditions, family)) return response.status(404).json({ error: "BoxPilot does not watch for that", code: "unknown_condition" });
    const problem = muteChangeProblem(request.body);
    if (problem) return response.status(400).json({ error: problem, code: "invalid_setting" });
    const self = request.boxpilotSession.owner.id;
    const at = new Date();
    const mutes = mutesWith(state.getSetting(alertMutesSetting, {}), family, request.body, { by: self, now: at });
    state.setSetting(alertMutesSetting, mutes, { updatedBy: self });
    const muted = muteOf(mutes, family, at);
    state.recordAudit("settings.watch.changed", { actorId: self, subjectId: family, details: { title: healthConditions[family], enabled: !muted?.off, snoozedUntil: muted?.until ?? null } });
    return response.json({ key: family, enabled: !muted?.off, snoozedUntil: muted?.until ?? null });
  });

  router.get("/settings/quiet-hours", (_request, response) => {
    response.json(notifications.quietHours());
  });

  router.put("/settings/quiet-hours", auth.requireCsrf, auth.requireRole("owner"), (request, response) => {
    const problem = quietHoursProblem(request.body);
    if (problem) return response.status(400).json({ error: problem, code: "invalid_setting" });
    const { enabled, start, end, holdHigh = false } = request.body;
    state.setSetting(quietHoursKey, { enabled, start, end, holdHigh }, { updatedBy: request.boxpilotSession.owner.id });
    state.recordAudit("notifications.quiet-hours", { actorId: request.boxpilotSession.owner.id, details: { enabled, start, end, holdHigh } });
    return response.json(notifications.quietHours());
  });

  router.get("/settings/approval-mode", (_request, response) => {
    response.json({ approvalMode: approvalModeOf(state), modes: approvalModes, elevationTtlMs });
  });

  router.put("/settings/approval-mode", auth.requireCsrf, async (request, response) => {
    const mode = request.body?.approvalMode;
    if (!approvalModes.includes(mode)) return response.status(400).json({ error: `approvalMode must be one of ${approvalModes.join(", ")}`, code: "invalid_setting" });
    const owner = await ownerWithPassword(request, response, "Owner password required to change the approval mode");
    if (!owner) return undefined;
    state.setSetting("approvalMode", mode, { updatedBy: owner.id });
    state.recordAudit("settings.approval-mode.changed", { actorId: owner.id, subjectId: owner.id, details: { approvalMode: mode } });
    return response.json({ approvalMode: mode, modes: approvalModes, elevationTtlMs });
  });

  // The shared VPN profile (M17.4): the non-secret description mirrored from vpn.profile.set, plus the
  // choices the form offers. The secrets stay in a root-owned file the web process never reads. Owner
  // only, matching vpn.profile.inspect: the description still names the VPN account (openvpnUser) and
  // the LAN ranges the kill switch exempts, which a viewer or operator has no call to read.
  router.get("/settings/vpn-profile", auth.requireRole("owner"), (_request, response) => {
    response.json({ profile: state.getSetting("vpnProfile", null), providers: vpnProviders, protocols: vpnProtocols });
  });

  // Where the copies go names an account: an SSH user and host, or a cloud account, bucket and
  // folder. An operator mirrors to it and the owner sets it; a viewer learns that one is set (Home's
  // off-box verdict needs no more) and, for the cloud, which provider, but not where.
  const seesDestinations = (request) => ["owner", "operator"].includes(request.boxpilotSession?.owner?.role);
  const lastSyncFor = (request, lastSync) => (seesDestinations(request) || !lastSync || typeof lastSync !== "object" ? lastSync : { ...lastSync, destination: null });

  // Cloud (rclone) destination: the non-secret description saved by backup.cloud.setup, plus the last mirror.
  router.get("/settings/cloud-destination", (request, response) => {
    const destination = state.getSetting("cloudDestination", null);
    const shown = destination && !seesDestinations(request) ? { provider: destination.provider ?? null } : destination;
    // The servers found in the folder, while it is still the one saved: names of other machines, so not for a viewer.
    const found = state.getSetting("cloudDestinationServers", null);
    const servers = destination && seesDestinations(request) && found?.target === cloudTarget(destination) ? found.servers : [];
    response.json({ destination: shown, lastSync: lastSyncFor(request, state.getSetting("cloudDestinationLastSync", null)), servers });
  });

  // Off-box SSH backup destination (M6.2). The key stays root-only on the server.
  router.get("/settings/backup-destination", (request, response) => {
    const destination = state.getSetting("backupDestination", null);
    response.json({ destination: destination && !seesDestinations(request) ? { hidden: true } : destination, lastSync: lastSyncFor(request, state.getSetting("backupDestinationLastSync", null)) });
  });

  router.put("/settings/backup-destination", auth.requireCsrf, async (request, response) => {
    const owner = await ownerWithPassword(request, response, "Owner password required to change the backup destination");
    if (!owner) return undefined;
    if (request.body?.destination === null) {
      state.setSetting("backupDestination", null, { updatedBy: owner.id });
      return response.json({ destination: null, lastSync: null });
    }
    try {
      const destination = normalizeDestination(request.body?.destination ?? {});
      state.setSetting("backupDestination", destination, { updatedBy: owner.id });
      state.recordAudit("settings.backup-destination.changed", { actorId: owner.id, subjectId: owner.id, details: { host: destination.host, user: destination.user, path: destination.path, port: destination.port } });
      return response.json({ destination, lastSync: state.getSetting("backupDestinationLastSync", null) });
    } catch (error) {
      return response.status(400).json({ error: error.message, code: "invalid_setting" });
    }
  });

  return router;
}
