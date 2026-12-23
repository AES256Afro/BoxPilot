import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRequest, createNotificationService, validateTarget } from "./notifications.mjs";
import { createStateStore } from "./state.mjs";

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function setup({ fetcher } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-notify-"));
  directories.push(directory);
  const store = createStateStore({ stateDirectory: directory });
  const bootstrap = store.createBootstrapToken();
  const owner = store.consumeBootstrapToken(bootstrap.token, { username: "operator", passwordHash: "hash" });
  const requests = [];
  const service = createNotificationService({
    store,
    fetcher: fetcher ?? vi.fn(async (url, options) => { requests.push({ url, options }); return { ok: true, status: 200 }; }),
  });
  return { store, owner, service, requests };
}

describe("failed-job notifications", () => {
  it("validates targets and builds the right request per kind", () => {
    expect(validateTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" })).toBeNull();
    expect(validateTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "bad topic!" })).toContain("topic");
    expect(validateTarget({ kind: "gotify", url: "http://127.0.0.1:8091" })).toContain("token");
    expect(validateTarget({ kind: "pager", url: "http://x" })).toContain("kind");

    const ntfy = buildRequest({ kind: "ntfy", url: "http://127.0.0.1:8093/", topic: "boxpilot" }, { title: "T", message: "M", priority: "high" });
    expect(ntfy.url).toBe("http://127.0.0.1:8093/boxpilot");
    expect(ntfy.options.headers).toMatchObject({ Title: "T", Priority: "high" });
    const gotify = buildRequest({ kind: "gotify", url: "http://127.0.0.1:8091", token: "app-token" }, { title: "T", message: "M" });
    expect(gotify.url).toBe("http://127.0.0.1:8091/message?token=app-token");
    expect(JSON.parse(gotify.options.body)).toEqual({ title: "T", message: "M", priority: 4 });
    const hook = buildRequest({ kind: "webhook", url: "http://127.0.0.1:9000/hook", token: "t" }, { title: "T", message: "M" });
    expect(JSON.parse(hook.options.body)).toMatchObject({ source: "boxpilot", title: "T" });
    expect(hook.options.headers.Authorization).toBe("Bearer t");
  });

  it("opens an approval when the push is tapped (M25.2), for an https address only", () => {
    const click = "https://homebox.example.ts.net/?approve=0f8b3c1e-1111-4222-8333-444455556666";
    const ntfy = buildRequest({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { title: "T", message: "M", click });
    expect(ntfy.options.headers.Click).toBe(click);
    const gotify = buildRequest({ kind: "gotify", url: "http://127.0.0.1:8091", token: "app-token" }, { title: "T", message: "M", click });
    expect(JSON.parse(gotify.options.body).extras).toEqual({ "client::notification": { click: { url: click } } });
    const hook = buildRequest({ kind: "webhook", url: "http://127.0.0.1:9000/hook" }, { title: "T", message: "M", click });
    expect(JSON.parse(hook.options.body).url).toBe(click);
    // Anything but a plain https address is left off rather than sent.
    for (const bad of ["http://homebox.local/?approve=x", "javascript:alert(1)", "https://user:pw@homebox.example/", "not a url"]) {
      expect(buildRequest({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { title: "T", message: "M", click: bad }).options.headers.Click, bad).toBeUndefined();
    }
    expect(buildRequest({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { title: "T", message: "M" }).options.headers.Click).toBeUndefined();
  });

  it("stores the target, never exposes the token, and sends a test", async () => {
    const { store, owner, service, requests } = await setup();
    expect(service.describe()).toMatchObject({ configured: false });
    service.setTarget({ kind: "gotify", url: "http://127.0.0.1:8091", token: "secret-token" }, { updatedBy: owner.id });
    expect(service.describe()).toEqual({ configured: true, kind: "gotify", url: "http://127.0.0.1:8091", topic: null, hasToken: true, guessable: false, second: { configured: false, kind: null, url: null, topic: null, hasToken: false } });
    expect(JSON.stringify(service.describe())).not.toContain("secret-token");
    await expect(service.send({ title: "T", message: "M" })).resolves.toEqual({ sent: true, kind: "gotify" });
    expect(requests).toHaveLength(1);
    expect(() => service.setTarget({ kind: "ntfy", url: "ftp://nope", topic: "x" })).toThrow("http");
    store.close();
  });

  // Settings never shows the token, so "Change" cannot put it back in the form: saving without
  // retyping it wiped it, and Gotify (which needs one) was refused as if none had ever been set.
  it("keeps the saved token when a change of the same service sends none, and only then", async () => {
    const { store, owner, service, requests } = await setup();
    service.setTarget({ kind: "gotify", url: "http://127.0.0.1:8091", token: "secret-token" }, { updatedBy: owner.id });
    expect(service.setTarget({ kind: "gotify", url: "http://127.0.0.1:8092" }, { updatedBy: owner.id })).toMatchObject({ url: "http://127.0.0.1:8092", token: "secret-token" });
    await service.send({ title: "T", message: "M" });
    expect(requests.at(-1).url).toBe("http://127.0.0.1:8092/message?token=secret-token");
    // A new token replaces it.
    expect(service.setTarget({ kind: "gotify", url: "http://127.0.0.1:8092", token: "new-token" }).token).toBe("new-token");
    // Another service does not inherit it.
    expect(service.setTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }).token).toBeNull();
    expect(() => service.setTarget({ kind: "gotify", url: "http://127.0.0.1:8091" })).toThrow("token is required");
    store.close();
  });

  it("takes the ntfy on this server as the target once its test was accepted, and never replaces one set in Settings (M35)", async () => {
    const { store, owner, service } = await setup();
    expect(service.adoptLocalNtfy({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot-Abc_123-xyz" }, { updatedBy: owner.id })).toMatchObject({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot-Abc_123-xyz" });
    expect(service.describe()).toMatchObject({ configured: true, kind: "ntfy", topic: "boxpilot-Abc_123-xyz" });
    // A second one is refused: the target set is somebody's, changed only with the password in Settings.
    expect(() => service.adoptLocalNtfy({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "other" }, { updatedBy: owner.id })).toThrow("was left as it is");
    expect(service.describe().topic).toBe("boxpilot-Abc_123-xyz");
    store.close();
    // Only the local ntfy the helper proved, never an address from anywhere else.
    const fresh = await setup();
    expect(() => fresh.service.adoptLocalNtfy({ kind: "ntfy", url: "https://ntfy.example", topic: "t" })).toThrow("did not say where ntfy answers");
    expect(() => fresh.service.adoptLocalNtfy({ kind: "webhook", url: "http://127.0.0.1:8093", topic: "t" })).toThrow("did not say where ntfy answers");
    fresh.store.close();
  });

  it("pushes once per failed job through the job-event stream and audits delivery", async () => {
    const { store, owner, service, requests } = await setup();
    service.setTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { updatedBy: owner.id });
    const stop = service.start();

    const job = store.createJob({ type: "op:app.backup", title: "Back up application data", risk: "medium", createdBy: owner.id, initialSteps: [] });
    store.transitionJob(job.id, "awaiting_approval", "applying");
    store.transitionJob(job.id, "applying", "failed", { error: "tar failed: disk full" });
    await new Promise((resolve) => setTimeout(resolve, 5)); // microtask emit + async send
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("http://127.0.0.1:8093/boxpilot");
    expect(requests[0].options.body).toContain("disk full");
    expect(requests[0].options.headers.Title).toContain("Back up application data failed");

    service.onJob({ ...store.getJob(job.id) }); // duplicate event: no second push
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requests).toHaveLength(1);
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "notifications.sent", subjectId: job.id })]));
    stop();
    store.close();
  });

  it("leaves a job that has its own announcement to it, and still pushes when unsure", async () => {
    // A scheduled run, an automation's step, a result not saved: announced once per condition by the
    // health alerts. Pushing the job as well is what made a nightly failure a nightly push.
    const requests = [];
    const store = { getSetting: (key, fallback = null) => (key === "notifications" ? { kind: "webhook", url: "http://127.0.0.1:9000/hook" } : fallback), recordAudit: vi.fn() };
    const claimed = vi.fn((job) => {
      if (job.id === "20000000-0000-4000-8000-000000000003") throw new Error("scheduler is not there yet");
      return job.id === "20000000-0000-4000-8000-000000000001";
    });
    const service = createNotificationService({ store, claimed, fetcher: vi.fn(async (url, options) => { requests.push({ url, options }); return { ok: true, status: 200 }; }) });
    service.onJob({ id: "20000000-0000-4000-8000-000000000001", state: "failed", title: "Back up application data", error: "disk full" });
    service.onJob({ id: "20000000-0000-4000-8000-000000000002", state: "failed", title: "Install package updates", error: "apt lock" });
    service.onJob({ id: "20000000-0000-4000-8000-000000000003", state: "failed", title: "Refresh package lists", error: "mirror down" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requests.map((request) => JSON.parse(request.options.body).title)).toEqual(["BoxPilot: Install package updates failed", "BoxPilot: Refresh package lists failed"]);
  });

  it("does not push an old failure again when a step is written to it after a restart", async () => {
    // This process has no memory of what the last one pushed. A job a restart cut off is told by
    // whoever owns it, and the rerun planner (M30.2) writes on it whether it ran again; a job that
    // ran out of time gets a step when it is retried with more time (M30.3). Neither is a new failure.
    const requests = [];
    const store = { getSetting: (key, fallback = null) => (key === "notifications" ? { kind: "webhook", url: "http://127.0.0.1:9000/hook" } : fallback), recordAudit: vi.fn() };
    const service = createNotificationService({ store, fetcher: vi.fn(async (url, options) => { requests.push({ url, options }); return { ok: true, status: 200 }; }) });
    const recovery = { name: "recovery", state: "required", detail: "The operation was interrupted by a BoxPilot restart" };
    service.onJob({ id: "30000000-0000-4000-8000-000000000001", state: "failed", title: "Sync Homepage with installed apps", error: "BoxPilot restarted", steps: [recovery, { name: "rerun", state: "started", detail: "Running again as job x" }] });
    service.onJob({ id: "30000000-0000-4000-8000-000000000002", state: "failed", title: "Refresh package lists", error: "BoxPilot restarted", steps: [recovery, { name: "rerun", state: "failed", detail: "Could not run it again" }] });
    service.onJob({ id: "30000000-0000-4000-8000-000000000003", state: "failed", title: "Update application", error: "did not finish", steps: [{ name: "timeout", state: "reached", detail: "x" }, { name: "retry", state: "staged", detail: "Staged again" }] });
    // The retry itself, or a rerun, failing is news: they carry their own "retry" and "rerun" steps, completed.
    service.onJob({ id: "30000000-0000-4000-8000-000000000004", state: "failed", title: "Update application", error: "pull failed", steps: [{ name: "retry", state: "completed", detail: "Trying again with more time" }] });
    service.onJob({ id: "30000000-0000-4000-8000-000000000005", state: "failed", title: "Sync Homepage with installed apps", error: "no homepage", steps: [{ name: "rerun", state: "completed", detail: "Ran again after BoxPilot restarted" }] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requests.map((request) => JSON.parse(request.options.body).title)).toEqual(["BoxPilot: Update application failed", "BoxPilot: Sync Homepage with installed apps failed"]);
  });

  it("audits delivery failures instead of throwing into the job path", async () => {
    const failing = vi.fn(async () => ({ ok: false, status: 500 }));
    const { store, owner, service } = await setup({ fetcher: failing });
    service.setTarget({ kind: "webhook", url: "http://127.0.0.1:9000/hook" }, { updatedBy: owner.id });
    service.onJob({ id: "10000000-0000-4000-8000-000000000000", state: "failed", title: "Anything", error: "boom" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "notifications.failed" })]));
    store.close();
  });

  // fetch() quotes the whole URL when it cannot use it: "Failed to parse URL from
  // http://gotify:8O80/message?token=..." or "...includes credentials: https://user:pass@...". That
  // text went into the audit log, which is kept for twenty thousand rows and copied into every
  // controller backup, and into the Settings page's error.
  it("refuses a target fetch cannot use, and never repeats its address in an error or the audit log", async () => {
    expect(validateTarget({ kind: "gotify", url: "http://gotify.lan:8O80", token: "gotify-app-token" })).toContain("url");
    expect(validateTarget({ kind: "webhook", url: "https://hook-user:hook-password@hooks.example/boxpilot" })).toContain("url");
    expect(validateTarget({ kind: "ntfy", url: "http://[fd00::1", topic: "private-topic" })).toContain("url");

    // A target saved before the check: every send fails, but the error names no part of it.
    const { store, owner, service } = await setup({ fetcher: globalThis.fetch });
    for (const target of [
      { kind: "gotify", url: "http://gotify.lan:8O80", topic: null, token: "gotify-app-token" },
      { kind: "webhook", url: "https://hook-user:hook-password@hooks.example/boxpilot", topic: null, token: null },
    ]) {
      store.setSetting("notifications", target, { updatedBy: owner.id });
      const failure = await service.send({ title: "T", message: "M" }).then(() => null, (error) => error);
      expect(failure?.message).toBeTruthy();
      expect(failure.message).not.toMatch(/gotify-app-token|hook-password|gotify\.lan|hooks\.example/);
      service.onJob({ id: crypto.randomUUID(), state: "failed", title: "Anything", error: "boom" });
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    const audit = JSON.stringify(store.listAudit(200));
    expect(audit).toContain("notifications.failed");
    expect(audit).not.toMatch(/gotify-app-token|hook-password/);
    store.close();
  });
});

describe("what the second sweep of 2026-11 found", () => {
  it("does not push a failure again when it is dismissed after a restart", async () => {
    const requests = [];
    const store = { getSetting: (key, fallback = null) => (key === "notifications" ? { kind: "webhook", url: "http://127.0.0.1:9000/hook" } : fallback), recordAudit: vi.fn() };
    const service = createNotificationService({ store, fetcher: vi.fn(async (url, options) => { requests.push({ url, options }); return { ok: true, status: 200 }; }) });
    service.onJob({ id: "20000000-0000-4000-8000-000000000009", state: "failed", title: "Back up Vaultwarden", error: "disk full", steps: [{ name: "apply", state: "failed" }, { name: "dismissed", state: "completed" }] });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requests).toEqual([]);
  });

  it("sends an ntfy title that is not plain ASCII as a header fetch will carry", () => {
    const target = { kind: "ntfy", url: "https://ntfy.example", topic: "box" };
    expect(buildRequest(target, { title: "BoxPilot: Back up Jellyfin failed", message: "m" }).options.headers.Title).toBe("BoxPilot: Back up Jellyfin failed");
    for (const title of ["Nightly — backups failed", "夜间备份 failed", "Baïkal failed"]) {
      const { url, options } = buildRequest(target, { title, message: "m" });
      expect(() => new Request(url, options)).not.toThrow();
      const sent = options.headers.Title;
      expect(sent).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      expect(Buffer.from(sent.slice(10, -2), "base64").toString("utf8")).toBe(title);
    }
  });
});

describe("Discord and Matrix, and a second target (M63)", () => {
  const discord = { kind: "discord", url: "https://discord.com/api/webhooks/123456789012345678/AbC-def_123" };
  const matrix = { kind: "matrix", url: "https://matrix.example.org", token: "syt_example_token", room: "!AbCdEf:example.org" };

  it("takes each service's own address and fields, and refuses what would leave its shape", () => {
    for (const target of [discord, { ...discord, url: "https://ptb.discordapp.com/api/webhooks/1/x" }, matrix, { ...matrix, room: "!Qx3uJbS8nV2l_JqzX6dPTH1N0aB4cD5eF6gH7iJ8kL9" }]) {
      expect(validateTarget(target), JSON.stringify(target)).toBeNull();
    }
    const refused = [
      // Another host is a webhook, not Discord, and a Discord address needs no token beside it.
      [{ ...discord, url: "https://discord.example/api/webhooks/1/x" }, "Discord webhook"],
      [{ ...discord, url: "http://discord.com/api/webhooks/1/x" }, "Discord webhook"],
      [{ ...discord, url: "https://discord.com/api/webhooks/1/x?wait=true" }, "Discord webhook"],
      [{ ...discord, token: "extra" }, "leave the token empty"],
      [{ kind: "telegram", url: "https://api.telegram.org", token: "1:x", chatId: "-1" }, "kind must be one of"],
      [{ ...matrix, room: "#alerts:example.org" }, "room ID"],
      [{ ...matrix, room: "!a/../../admin:example.org" }, "room ID"],
      [{ ...matrix, token: "" }, "token is required for Matrix"],
      // A line break in any token: fetch's refusal would quote the header, token and all.
      [{ kind: "webhook", url: "https://hooks.example/x", token: "abc\r\nX-Injected: 1" }, "token is invalid"],
      [{ ...matrix, token: "syt token" }, "token is invalid"],
    ];
    for (const [target, problem] of refused) expect(validateTarget(target), JSON.stringify(target)).toContain(problem);
  });

  it("sends each one in its own shape, as plain text, with nobody pinged by a title", () => {
    const click = "https://homebox.example.ts.net/?approve=1";
    const toDiscord = buildRequest(discord, { title: "@everyone Back up failed", message: "disk full", click });
    expect(toDiscord.url).toBe(discord.url);
    expect(JSON.parse(toDiscord.options.body)).toEqual({ username: "BoxPilot", content: `@everyone Back up failed\n\ndisk full\n\n${click}`, allowed_mentions: { parse: [] } });
    expect(JSON.parse(buildRequest(discord, { title: "T", message: "x".repeat(5000) }).options.body).content).toHaveLength(2000);

    const toMatrix = buildRequest(matrix, { title: "T", message: "M", txn: "txn/1" });
    expect(toMatrix.url).toBe("https://matrix.example.org/_matrix/client/v3/rooms/!AbCdEf%3Aexample.org/send/m.room.message/txn%2F1");
    expect(toMatrix.options).toMatchObject({ method: "PUT", headers: { Authorization: "Bearer syt_example_token" } });
    expect(JSON.parse(toMatrix.options.body)).toEqual({ msgtype: "m.text", body: "T\n\nM" });
    // Each push its own event: a repeated transaction id would be taken as the same message.
    expect(buildRequest(matrix, { title: "T", message: "M" }).url).not.toBe(buildRequest(matrix, { title: "T", message: "M" }).url);
  });

  it("keeps a second target beside the first, sends every push to both, and never shows a token", async () => {
    const { store, owner, service, requests } = await setup();
    expect(() => service.setTarget(discord, { updatedBy: owner.id, slot: "second" })).toThrow("Set where alerts go first");
    expect(() => service.setTarget(discord, { updatedBy: owner.id, slot: "third" })).toThrow("slot must be first or second");
    service.setTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { updatedBy: owner.id });
    service.setTarget(matrix, { updatedBy: owner.id, slot: "second" });
    expect(service.describe()).toEqual({
      configured: true, kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot", hasToken: false, guessable: false,
      second: { configured: true, kind: "matrix", url: "https://matrix.example.org", topic: null, hasToken: true, guessable: false, room: "!AbCdEf:example.org" },
    });
    expect(JSON.stringify(service.describe())).not.toContain(matrix.token);
    // A change to the second that sends no token keeps the saved one, as the first's does.
    expect(service.setTarget({ ...matrix, token: undefined, room: "!Other:example.org" }, { updatedBy: owner.id, slot: "second" })).toMatchObject({ token: matrix.token, room: "!Other:example.org" });
    await expect(service.send({ title: "T", message: "M" })).resolves.toEqual({ sent: true, kind: "ntfy" });
    expect(requests.map((request) => request.url)).toEqual(["http://127.0.0.1:8093/boxpilot", expect.stringContaining("https://matrix.example.org/_matrix/client/v3/rooms/")]);
    // A test is for one target.
    await service.send({ title: "Test", message: "M" }, { immediate: true, slot: "second" });
    expect(requests.at(-1).url).toContain("/_matrix/");
    expect(requests).toHaveLength(3);
    expect(store.listAudit().map((entry) => entry.type)).toEqual(expect.arrayContaining(["notifications.configured"]));
    expect(JSON.stringify(store.listAudit(200))).not.toContain(matrix.token);
    store.close();
  });

  it("counts a push sent when one target took it, audits the one that refused, and names both when neither did", async () => {
    let refuse = (_url) => false;
    const { store, owner, service } = await setup({ fetcher: vi.fn(async (url) => (refuse(url) ? { ok: false, status: 503 } : { ok: true, status: 200 })) });
    service.setTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { updatedBy: owner.id });
    service.setTarget(matrix, { updatedBy: owner.id, slot: "second" });
    refuse = (url) => url.includes("matrix");
    await expect(service.send({ title: "T", message: "M" })).resolves.toEqual({ sent: true, kind: "ntfy", failed: [{ slot: "second", kind: "matrix", error: "The notification target answered 503" }] });
    expect(store.listAudit()).toEqual(expect.arrayContaining([expect.objectContaining({ type: "notifications.failed", details: expect.objectContaining({ slot: "second", kind: "matrix" }) })]));
    refuse = () => true;
    await expect(service.send({ title: "T", message: "M" })).rejects.toThrow("The first target: The notification target answered 503; the second target: The notification target answered 503");
    await expect(service.send({ title: "T", message: "M" }, { slot: "first" })).rejects.toThrow(/^The notification target answered 503$/);
    expect(JSON.stringify(store.listAudit(200))).not.toContain(matrix.token);
    store.close();
  });

  it("moves the second up when the first is turned off, so nothing set goes unread", async () => {
    const { store, owner, service } = await setup();
    service.setTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { updatedBy: owner.id });
    service.setTarget(discord, { updatedBy: owner.id, slot: "second" });
    service.setTarget(null, { updatedBy: owner.id });
    expect(service.describe()).toMatchObject({ configured: true, kind: "discord", second: { configured: false } });
    expect(service.getTarget()).toMatchObject({ kind: "discord" });
    service.setTarget(matrix, { updatedBy: owner.id, slot: "second" });
    service.setTarget(null, { updatedBy: owner.id, slot: "second" });
    expect(service.describe()).toMatchObject({ kind: "discord", second: { configured: false } });
    service.setTarget(null, { updatedBy: owner.id });
    expect(service.describe()).toMatchObject({ configured: false, second: { configured: false } });
    store.close();
  });

  it("still sends to the second target when the first is a leftover Telegram one", async () => {
    const { store, owner, service, requests } = await setup();
    service.setTarget({ kind: "ntfy", url: "http://127.0.0.1:8093", topic: "boxpilot" }, { updatedBy: owner.id });
    service.setTarget(discord, { updatedBy: owner.id, slot: "second" });
    store.setSetting("notifications", { kind: "telegram", url: "https://api.telegram.org", topic: null, token: "1:old-bot-token", chatId: "-1" });
    await expect(service.send({ title: "T", message: "M" })).resolves.toMatchObject({ sent: true, kind: "discord" });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests)).not.toContain("old-bot-token");
    expect(service.describe()).toMatchObject({ configured: false, second: { configured: true, kind: "discord" } });
    store.close();
  });

  it("treats a Telegram target saved before Telegram was removed as no target, and never sends to it", async () => {
    const { store, service, requests } = await setup();
    const telegram = { kind: "telegram", url: "https://api.telegram.org", topic: null, token: "1:old-bot-token", chatId: "-1" };
    store.setSetting("notifications", telegram);
    store.setSetting("notifications.second", telegram);
    expect(service.getTarget()).toBeNull();
    expect(service.describe()).toEqual({ configured: false, kind: null, url: null, topic: null, hasToken: false, second: { configured: false, kind: null, url: null, topic: null, hasToken: false } });
    await expect(service.send({ title: "T", message: "M" })).rejects.toThrow("No notification target is configured");
    expect(requests).toHaveLength(0);
    store.close();
  });
});
