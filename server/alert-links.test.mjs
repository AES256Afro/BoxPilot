import { describe, expect, it, vi } from "vitest";
import { alertClick } from "./alert-links.mjs";
import { createHealthAlerts, healthConditions, noticeKinds } from "./health-alerts.mjs";
import { createNotificationService } from "./notifications.mjs";
import { pushSettingsKey } from "./push-approvals.mjs";
import { destinationOf } from "../src/shell/NotificationCentre.tsx";

const home = "https://homebox.example.ts.net";
const saved = (openAt) => ({ getSetting: (key, fallback) => (key === pushSettingsKey ? { openAt } : fallback) });

describe("the page a push opens is the page the bell opens", () => {
  // Every family the server announces, a key with a subject, the families only a prefix rule
  // catches, and one nothing knows.
  const families = [
    ...Object.keys(healthConditions), ...Object.keys(noticeKinds),
    "job.failed", "approval.waiting", "storage.mount.full:/mnt/media", "docker.unhealthy:bp-jellyfin", "hosted.down:example.com",
    "storage.anything", "smart.anything", "docker.anything", "hosted.anything", "something.new",
  ];

  it.each(families)("%s", (family) => {
    const key = family.includes(":") ? family : `${family}:subject`;
    const bell = destinationOf({ key, family: family.split(":")[0] });
    // The bell opens a job in Activity, which has no address: its push opens Today, whose row for the job opens Activity.
    const expected = bell.kind === "activity" ? `${home}/?view=today` : `${home}/?view=${bell.view}${bell.tab ? `&tab=${bell.tab}` : ""}`;
    expect(alertClick(saved(home), key)).toEqual({ click: expected });
  });

  it("puts nothing of the key's subject in the link", () => {
    for (const key of ["storage.mount.full:/mnt/media&view=x#y", "job.failed:20000000-0000-4000-8000-000000000001", "weird&tab=x#frag:../..", "", "__proto__"]) {
      expect(alertClick(saved(home), key).click).toMatch(/^https:\/\/homebox\.example\.ts\.net\/\?view=[a-z]+(&tab=[a-z]+)?$/);
    }
  });
});

describe("the address a push links to", () => {
  it.each([
    ["https://homebox.example.ts.net/", "https://homebox.example.ts.net/?view=storage&tab=mounts"],
    ["https://homebox.example.ts.net:8443", "https://homebox.example.ts.net:8443/?view=storage&tab=mounts"],
    ["https://[fd7a:115c:a1e0::1]:8443/", "https://[fd7a:115c:a1e0::1]:8443/?view=storage&tab=mounts"],
    ["https://192.168.1.10", "https://192.168.1.10/?view=storage&tab=mounts"],
    ["HTTPS://HomeBox.LAN:443", "https://homebox.lan/?view=storage&tab=mounts"],
  ])("%s is used", (openAt, link) => {
    expect(alertClick(saved(openAt), "storage.mount.full:/mnt/media")).toEqual({ click: link });
  });

  // Anything but a bare https origin gives no link at all, never a link to somewhere else.
  it.each([
    "http://homebox.lan", "http://homebox", "https://homebox.lan/app", "https://homebox.lan/?x=1", "https://homebox.lan?view=evil", "https://homebox.lan/#frag",
    "https://alex:pw@homebox.lan", "https://homebox.lan\\@evil.example", "https://evil.example#@homebox.lan", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd",
    "//homebox.lan", "https://", "", null, undefined, 42, {}, ["https://homebox.lan"],
  ])("%j gives no link", (openAt) => {
    expect(alertClick(saved(openAt), "storage.mount.full:/mnt/media")).toEqual({});
  });

  it("gives no link when nothing is saved, or the setting cannot be read", () => {
    expect(alertClick({ getSetting: (_key, fallback) => fallback }, "system.reboot")).toEqual({});
    expect(alertClick({ getSetting: () => "not an object" }, "system.reboot")).toEqual({});
    expect(alertClick({ getSetting: () => { throw new Error("database is closed"); } }, "system.reboot")).toEqual({});
  });
});

/** A store that keeps settings, and the real notification service sending to what `target` says. */
function world({ openAt = home, target }) {
  const settings = new Map([["notifications", target], ...(openAt ? [[pushSettingsKey, { openAt }]] : [])]);
  const store = { getSetting: (key, fallback) => settings.get(key) ?? fallback, setSetting: (key, value) => settings.set(key, value), recordAudit: vi.fn(), subscribeJobs: () => () => {} };
  const requests = [];
  const notifications = createNotificationService({ store, now: () => new Date("2026-12-24T12:00:00Z"), fetcher: /** @type {any} */ (async (url, options) => { requests.push({ url, options }); return { ok: true, status: 200 }; }) });
  return { store, settings, notifications, requests };
}

const ntfy = { kind: "ntfy", url: "http://127.0.0.1:8093", topic: "house-alerts-4f1c9a7e2b", token: null };
const gotify = { kind: "gotify", url: "http://127.0.0.1:8091", topic: null, token: "app-token" };
/** The link each request carries, as that service reads it. */
const linkOf = (target, request) => (target.kind === "ntfy" ? request.options.headers.Click : JSON.parse(request.options.body).extras?.["client::notification"]?.click?.url);
const sent = async (requests, count) => { await vi.waitFor(() => expect(requests).toHaveLength(count)); return requests.at(-1); };

describe.each([["ntfy", ntfy], ["Gotify", gotify]])("a push to %s carries its link", (_name, target) => {
  const inventory = (usedPercent) => ({ inspect: async () => ({ storage: { root: { usedPercent }, filesystems: { mounts: [{ target: "/mnt/media", usedPercent, capacityState: usedPercent >= 90 ? "critical" : "healthy" }] } } }) });

  it("a condition, and its all-clear, open the page that answers it", async () => {
    const { store, notifications, requests } = world({ target });
    let disk = inventory(97);
    const alerts = createHealthAlerts({ inventory: { inspect: () => disk.inspect() }, notifications, store, now: () => new Date("2026-12-24T12:00:00Z") });
    const round = await alerts.check();
    expect(round.sent.length).toBeGreaterThan(0);
    const links = requests.map((request) => linkOf(target, request));
    expect(links).toContain(`${home}/?view=system&tab=housekeeping`);
    expect(links).toContain(`${home}/?view=storage&tab=mounts`);

    requests.length = 0;
    disk = inventory(40);
    expect((await alerts.check()).sent.every((key) => key.startsWith("resolved:"))).toBe(true);
    expect(requests.map((request) => linkOf(target, request)).sort()).toEqual([`${home}/?view=storage&tab=mounts`, `${home}/?view=system&tab=housekeeping`]);
  });

  it("a failure someone reported, and its next success", async () => {
    const { store, notifications, requests } = world({ target });
    const alerts = createHealthAlerts({ inventory: { inspect: async () => ({}) }, notifications, store, now: () => new Date("2026-12-24T12:00:00Z") });
    await alerts.raise({ key: "schedule.failed:nightly", title: "Nightly backup failed", message: "tar: disk full" });
    expect(linkOf(target, requests.at(-1))).toBe(`${home}/?view=system&tab=schedules`);
    expect(await alerts.clear("schedule.failed:nightly")).toMatchObject({ cleared: true, sent: true });
    expect(requests).toHaveLength(2);
    expect(linkOf(target, requests.at(-1))).toBe(`${home}/?view=system&tab=schedules`);
  });

  it("news opens its page", async () => {
    const { store, notifications, requests } = world({ target });
    const alerts = createHealthAlerts({ inventory: { inspect: async () => ({}) }, notifications, store, now: () => new Date("2026-12-24T12:00:00Z") });
    await alerts.tell({ key: "release.available", title: "Version 1.272.0 is out", message: "Open System to install it." });
    expect(linkOf(target, requests.at(-1))).toBe(`${home}/?view=system&tab=updates`);
  });

  it("a failed job opens Today, where its row opens it in Activity", async () => {
    const { notifications, requests } = world({ target });
    notifications.onJob({ id: "20000000-0000-4000-8000-000000000001", state: "failed", title: "Back up application data", error: "disk full" });
    const request = await sent(requests, 1);
    expect(linkOf(target, request)).toBe(`${home}/?view=today`);
    // The job's id is in neither the link nor, for ntfy, any header.
    expect(JSON.stringify(request)).not.toContain("20000000-0000-4000-8000-000000000001");
  });

  it("with no address saved, each goes out as before, with no link", async () => {
    const { store, notifications, requests } = world({ target, openAt: null });
    const alerts = createHealthAlerts({ inventory: { inspect: async () => ({}) }, notifications, store, now: () => new Date("2026-12-24T12:00:00Z") });
    await alerts.raise({ key: "schedule.failed:nightly", title: "Nightly backup failed", message: "tar: disk full" });
    await alerts.clear("schedule.failed:nightly");
    await alerts.tell({ key: "release.available", title: "Version 1.272.0 is out", message: "Open System to install it." });
    notifications.onJob({ id: "20000000-0000-4000-8000-000000000002", state: "failed", title: "Install package updates", error: "apt lock" });
    await sent(requests, 4);
    for (const request of requests) {
      expect(linkOf(target, request)).toBeUndefined();
      if (target.kind === "ntfy") expect(Object.keys(request.options.headers)).not.toContain("Click");
      else expect(JSON.parse(request.options.body)).not.toHaveProperty("extras");
    }
  });

  it("an address saved wrong sends the push with no link", async () => {
    const { notifications, requests } = world({ target, openAt: "http://homebox.lan" });
    notifications.onJob({ id: "20000000-0000-4000-8000-000000000003", state: "failed", title: "Refresh package lists", error: "mirror down" });
    expect(linkOf(target, await sent(requests, 1))).toBeUndefined();
  });
});
