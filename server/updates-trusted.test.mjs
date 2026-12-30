/**
 * Updates you can trust (M59), the parts outside the app helper: the manifest's health check over
 * HTTP and release notes, the root task that waits for an answer, the reboot night's task and its
 * report, the watch after an update that puts an app back, and the release notes read from GitHub.
 * Hold, skip and the trial an update leaves are in app-helper.test.mjs, beside the updates they change.
 */
import { describe, expect, it, vi } from "vitest";
import { validateManifest } from "./catalog/schema.mjs";
import { waitForAnswer } from "./tasks/reachability.mjs";
import { rebootRequired, systemReboot } from "./tasks/system.mjs";
import { createRebootNight, rebootNightRecord, rebootNightWords } from "./reboot-night.mjs";
import { createUpdateTrials, judgeTrial } from "./update-trials.mjs";
import { createAppReleaseNotes, githubReleaseOf, plainNotes } from "./app-release-notes.mjs";
import { registry } from "./ops/index.mjs";

const base = { schemaVersion: 2, id: "demo", name: "Demo", category: "Test", description: "A demo", image: { reference: "nginx:1.27", version: "1.27" }, ports: [{ id: "web", container: 80, host: 8080 }, { id: "dns", container: 53, host: 53, protocol: "udp" }] };

describe("the manifest's health check over HTTP and its release notes", () => {
  it("takes kind http with one of the app's TCP ports and an absolute path, and nothing else", () => {
    const { manifest, errors } = validateManifest({ ...base, health: { kind: "http", port: "web", path: "/healthz?full=1" } });
    expect(errors).toEqual([]);
    expect(manifest.health).toMatchObject({ kind: "http", port: "web", path: "/healthz?full=1" });
    expect(validateManifest({ ...base, health: { kind: "http", port: "web" } }).manifest.health.path).toBe("/");
    const refused = (health) => validateManifest({ ...base, health }).errors.join(" ");
    expect(refused({ kind: "http" })).toMatch(/health\.port/);
    expect(refused({ kind: "http", port: "dns" })).toMatch(/TCP ports/);
    expect(refused({ kind: "http", port: "nope" })).toMatch(/health\.port/);
    for (const path of ["health", "//evil.example/x", "/a b", "/x\ny", `/${"a".repeat(200)}`]) expect(refused({ kind: "http", port: "web", path }), path).toMatch(/health\.path/);
    expect(refused({ kind: "running", port: "web" })).toMatch(/for kind: http/);
    expect(validateManifest({ ...base }).manifest.health).not.toHaveProperty("port");
  });

  it("names where a version's release notes are, with {version} filled in", () => {
    const { manifest, errors } = validateManifest({ ...base, image: { ...base.image, releaseNotes: "https://github.com/nginx/nginx/releases/tag/release-{version}" } });
    expect(errors).toEqual([]);
    expect(manifest.image.releaseNotes).toBe("https://github.com/nginx/nginx/releases/tag/release-1.27");
    expect(validateManifest(base).manifest.image.releaseNotes).toBeNull();
    for (const releaseNotes of ["http://example.org/notes", "javascript:alert(1)", "https://example.org/a b", "https://example.org/\"x", 42]) {
      expect(validateManifest({ ...base, image: { ...base.image, releaseNotes } }).errors.join(" "), String(releaseNotes)).toMatch(/releaseNotes/);
    }
    // {version} with no version to put there.
    expect(validateManifest({ ...base, image: { reference: "nginx:1.27", releaseNotes: "https://example.org/{version}" } }).errors.join(" ")).toMatch(/releaseNotes/);
  });
});

describe("the root task that waits for an app's web page", () => {
  const clockFrom = (start = 0) => { let at = start; return { clock: () => at, sleep: async (ms) => { at += ms; } }; };

  it("asks until it answers under 500, and counts a sign-in page or a redirect as up", async () => {
    const answers = [{ outcome: "refused" }, { outcome: "answered", status: 502 }, { outcome: "answered", status: 401 }];
    const probe = vi.fn(async () => answers.shift());
    const result = await waitForAnswer({ url: "http://127.0.0.1:8080/health", timeoutSeconds: 30 }, { probe, ...clockFrom() });
    expect(result).toEqual({ answered: true, status: 401, attempts: 3 });
    expect(probe).toHaveBeenCalledWith("http://127.0.0.1:8080/health", expect.any(Number));
  });

  it("gives up at its time and says what it last met", async () => {
    const probe = vi.fn(async () => ({ outcome: "answered", status: 503 }));
    const result = await waitForAnswer({ url: "http://[::1]:8080/", timeoutSeconds: 10 }, { probe, ...clockFrom() });
    expect(result).toMatchObject({ answered: false, last: "it answered with HTTP 503" });
    expect(probe.mock.calls.length).toBeLessThanOrEqual(5);
  });

  it("asks only plain http to an address, never a name, a scheme or credentials it was handed", async () => {
    const probe = vi.fn();
    for (const url of ["https://127.0.0.1/", "http://router.example/", "http://user:pass@127.0.0.1/", "file:///etc/shadow", "gopher://127.0.0.1/", "not a url", undefined]) {
      await expect(waitForAnswer({ url, timeoutSeconds: 5 }, { probe }), String(url)).rejects.toThrow();
    }
    for (const timeoutSeconds of [0, 901, 1.5, "30"]) await expect(waitForAnswer({ url: "http://127.0.0.1/", timeoutSeconds }, { probe })).rejects.toThrow(/timeoutSeconds/);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe("the reboot night", () => {
  it("restarts only when an update asks for it, and names the packages that asked", async () => {
    const run = vi.fn(async () => ({ ok: true, stdout: "", stderr: "" }));
    const prepare = vi.fn(async () => ({ drives: [], containers: null }));
    const quiet = await systemReboot({ onlyIfRequired: true }, { run, prepare, required: async () => ({ required: false }) });
    expect(quiet).toEqual({ scheduled: false, required: false });
    expect(run).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    const asked = await systemReboot({ onlyIfRequired: true, delaySeconds: 30 }, { run, prepare, required: async () => ({ required: true, packages: ["linux-image-6.8.0-51-generic"] }) });
    expect(asked).toMatchObject({ scheduled: true, inSeconds: 30, required: true, packages: ["linux-image-6.8.0-51-generic"] });
    await expect(systemReboot({ onlyIfRequired: true }, { run, prepare, required: async () => ({ required: null }) })).rejects.toThrow(/left running/);
    // Restart the server itself still restarts whatever the flag says.
    run.mockClear();
    await systemReboot({}, { run, prepare, required: async () => ({ required: false }) });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("reads the flag and keeps only package names from the list beside it", async () => {
    const listed = "linux-image-6.8.0-51-generic\nlibc6\nlibc6\n../../etc/passwd\n$(reboot)\n\u001b[31mred\n" + "x".repeat(200);
    expect(await rebootRequired({ exists: async () => true, readText: async () => listed })).toEqual({ required: true, packages: ["linux-image-6.8.0-51-generic", "libc6"] });
    expect(await rebootRequired({ exists: async () => false, readText: async () => "" })).toEqual({ required: false });
    expect(await rebootRequired({ exists: async () => null, readText: async () => "" })).toEqual({ required: null });
    expect(await rebootRequired({ exists: async () => true, readText: async () => { throw new Error("gone"); } })).toEqual({ required: true, packages: [] });
  });

  it("is the owner's, schedulable, and notes which apps ran before it restarts", async () => {
    const operation = registry.get("system.reboot.when-needed");
    expect(operation).toMatchObject({ risk: "medium", minimumRole: "owner", restartsService: true });
    const runTask = vi.fn(async () => ({ scheduled: true, inSeconds: 30, required: true, packages: ["linux-image-6.8.0-51-generic"] }));
    const apps = { inspect: async () => ({ applications: [{ id: "jellyfin", installed: true, container: { running: true } }, { id: "stopped", installed: true, container: { running: false } }] }) };
    const result = await operation.run({}, { runUnit: { runTask }, apps, jobLog: null, progress: () => {} });
    expect(result).toEqual({ rebooting: true, inSeconds: 30, packages: ["linux-image-6.8.0-51-generic"], running: ["jellyfin"] });
    expect(runTask).toHaveBeenCalledWith("system.reboot", { delaySeconds: 30, onlyIfRequired: true }, expect.objectContaining({ timeoutMs: 240_000 }));
    runTask.mockResolvedValueOnce({ scheduled: false, required: false });
    expect(await operation.run({}, { runUnit: { runTask }, apps, jobLog: null, progress: () => {} })).toEqual({ rebooting: false });
  });

  it("says after the restart whether every app that ran came back, and says it once", async () => {
    const at = new Date("2026-12-04T04:00:00Z");
    const record = rebootNightRecord({ rebooting: true, running: ["jellyfin", "pi-hole", "removed", "../x"], packages: ["linux-image-6.8.0-51-generic", "bad name"] }, at);
    expect(record).toEqual({ at: at.toISOString(), running: ["jellyfin", "pi-hole", "removed"], packages: ["linux-image-6.8.0-51-generic"], reported: false });
    expect(rebootNightRecord({ rebooting: false }, at)).toBeNull();
    const applications = [
      { id: "jellyfin", name: "Jellyfin", installed: true, container: { running: true } },
      { id: "pi-hole", name: "Pi-hole", installed: true, container: { running: false } },
      { id: "new-app", name: "New", installed: true, container: { running: false } },
    ];
    expect(rebootNightWords(record, applications)).toEqual({ tone: "high", message: "The server restarted for its updates (linux-image-6.8.0-51-generic). 1 of 2 apps came back; not running: Pi-hole. Start it from Apps, where the Logs tab says why." });
    applications[1].container.running = true;
    expect(rebootNightWords(record, applications).message).toBe("The server restarted for its updates (linux-image-6.8.0-51-generic). All 2 apps it was running came back.");
    expect(rebootNightWords({ ...record, running: null }, applications).message).toMatch(/could not be read/);

    let saved = record;
    const store = { getSetting: () => saved, setSetting: (_key, value) => { saved = value; } };
    const tell = vi.fn(async () => ({}));
    const night = createRebootNight({ store, readApps: async () => ({ applications }), alerts: { tell }, bootedAt: () => new Date("2026-12-04T04:01:00Z"), now: () => new Date("2026-12-04T04:12:00Z") });
    expect(await night.report()).toBe(true);
    expect(tell).toHaveBeenCalledWith(expect.objectContaining({ key: "reboot.night", title: "The server restarted for its updates" }));
    expect(saved.reported).toBe(true);
    expect(await night.report()).toBe(false);
    expect(tell).toHaveBeenCalledTimes(1);
    // BoxPilot started again without the host: nothing yet, and an hour on it says the restart did not happen.
    saved = record;
    const notYet = createRebootNight({ store, readApps: async () => ({ applications }), alerts: { tell }, bootedAt: () => new Date("2026-12-01T00:00:00Z"), now: () => new Date("2026-12-04T04:20:00Z") });
    expect(await notYet.report()).toBe(false);
    const late = createRebootNight({ store, readApps: async () => ({ applications }), alerts: { tell }, bootedAt: () => new Date("2026-12-01T00:00:00Z"), now: () => new Date("2026-12-04T05:30:00Z") });
    expect(await late.report()).toBe(true);
    expect(tell).toHaveBeenLastCalledWith(expect.objectContaining({ title: "The server did not restart for its updates" }));
  });
});

describe("the watch after an update", () => {
  const trial = { since: "2026-12-03T03:00:00.000Z", until: "2026-12-04T03:00:00.000Z", version: "10.11.12", from: "jellyfin/jellyfin:10.11.11", restarts: 1 };
  const app = (container, extra = {}) => ({ id: "jellyfin", name: "Jellyfin", installed: true, trial, container: { exists: true, running: true, status: "running", health: "none", restarts: 1, ...container }, ...extra });

  it("judges a crash loop, a stop by itself and a failing health check, and nothing a person did", () => {
    expect(judgeTrial(app({}))).toEqual({ well: true });
    expect(judgeTrial(app({ status: "restarting", restarts: 2 }))).toEqual({ well: false, why: "it kept restarting (1 times since the update)" });
    expect(judgeTrial(app({ restarts: 4 }))).toEqual({ well: false, why: "it kept restarting (3 times since the update)" });
    expect(judgeTrial(app({ running: false, status: "exited", exitCode: 137 }))).toEqual({ well: false, stopped: true, why: "it is stopped (exit code 137)" });
    expect(judgeTrial(app({ running: false, status: "exited" }), { stoppedOnPurpose: true })).toBeNull();
    expect(judgeTrial(app({ health: "unhealthy" }))).toEqual({ well: false, why: "Docker's health check for it failed" });
    expect(judgeTrial(app({ status: "paused" }))).toBeNull();
    expect(judgeTrial(app({ exists: false }))).toBeNull();
    expect(judgeTrial({ ...app({}), trial: null })).toBeNull();
  });

  /** A server with one app on trial, an owner, and jobs that record what they were asked. */
  function server({ container = {}, active = [], approve = async () => ({}) } = {}) {
    let at = Date.parse("2026-12-03T05:00:00Z");
    const settings = new Map();
    const staged = [];
    const told = [];
    const entry = app(container);
    const trials = createUpdateTrials({
      readApps: async () => ({ applications: [entry] }),
      store: { getSetting: (key, fallback) => settings.get(key) ?? fallback, setSetting: (key, value) => settings.set(key, value), listActiveJobs: () => active, listOwners: () => [{ id: "op-1", role: "operator" }, { id: "owner-1", role: "owner" }] },
      jobs: { createOperationJob: async (operationId, parameters, ownerId, options) => { staged.push({ operationId, parameters, ownerId, options }); return { id: `job-${staged.length}` }; }, approveAndStart: approve, cancelJob: vi.fn() },
      alerts: { tell: async (notice) => { told.push(notice); return {}; } },
      now: () => new Date(at),
    });
    return { trials, entry, staged, told, settings, later: (ms) => { at += ms; }, active };
  }

  it("names the helper containers when only those moved, not a version that did not change", async () => {
    const parts = { trial: { ...trial, version: "10.11.11", from: "jellyfin/jellyfin:10.11.11", parts: ["database", "cache"] } };
    const { trials, entry, told, later } = server({ container: { status: "restarting", restarts: 5 } });
    Object.assign(entry, parts);
    await trials.tick(); later(4 * 60_000); await trials.tick();
    expect(told[0].message).toBe("Jellyfin: it kept restarting (4 times since the update) after an update of its database and cache, so BoxPilot is putting the images before it back and skipping that update. The next one will be offered as usual.");
    const refused = server({ container: { status: "restarting", restarts: 5 }, approve: async () => { throw new Error("the helper is not answering"); } });
    Object.assign(refused.entry, parts);
    await refused.trials.tick(); refused.later(4 * 60_000); await refused.trials.tick();
    expect(refused.told[0].message).toMatch(/after an update of its database and cache, and BoxPilot could not put that back by itself \(the helper is not answering\)/);
    const stopped = server({ container: { running: false, status: "exited", exitCode: 1 } });
    Object.assign(stopped.entry, parts);
    await stopped.trials.tick(); stopped.later(4 * 60_000); await stopped.trials.tick();
    expect(stopped.told[0].message).toMatch(/^Jellyfin was updated \(its database and cache\) in the last day and is now stopped \(exit code 1\)/);
  });

  it("puts an app back after two bad looks four minutes apart, as the owner, and tells them", async () => {
    const { trials, staged, told, later } = server({ container: { status: "restarting", restarts: 5 } });
    expect(await trials.tick()).toEqual({ judged: 1, putBack: [] });
    later(2 * 60_000);
    expect((await trials.tick()).putBack).toEqual([]);
    later(2 * 60_000);
    expect((await trials.tick()).putBack).toEqual(["jellyfin"]);
    expect(staged).toEqual([{ operationId: "app.rollback", parameters: { id: "jellyfin", why: "it kept restarting (4 times since the update) after the update" }, ownerId: "owner-1", options: { role: "owner" } }]);
    expect(registry.validate("app.rollback", staged[0].parameters)).toBeNull();
    expect(told[0]).toMatchObject({ key: "app.update.reverted:jellyfin", title: "Jellyfin put back on its earlier version", priority: "high" });
    expect(told[0].message).toMatch(/Jellyfin 10\.11\.12 it kept restarting .* putting it back on jellyfin:10\.11\.11 and skipping that version/);
    // Tried once for this trial: never again, however long it stays bad.
    later(10 * 60_000);
    await trials.tick();
    expect(staged).toHaveLength(1);
  });

  it("says a stopped app is stopped, once, and leaves it: somebody stopped it", async () => {
    const { trials, staged, told, later } = server({ container: { running: false, status: "exited", exitCode: 143 } });
    for (let look = 0; look < 4; look += 1) { await trials.tick(); later(5 * 60_000); }
    expect(staged).toEqual([]);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: "Jellyfin is stopped after its update", message: expect.stringMatching(/now stopped \(exit code 143\)\. If you stopped it, there is nothing to do/) });
  });

  it("still puts back an app that was started again after that notice and will not stay up", async () => {
    const { trials, entry, staged, told, later } = server({ container: { running: false, status: "exited", exitCode: 143 } });
    for (let look = 0; look < 3; look += 1) { await trials.tick(); later(5 * 60_000); }
    expect(told).toHaveLength(1);
    Object.assign(entry.container, { running: true, status: "running", exitCode: 0 });
    await trials.tick();
    later(5 * 60_000);
    Object.assign(entry.container, { health: "unhealthy" });
    for (let look = 0; look < 3; look += 1) { await trials.tick(); later(5 * 60_000); }
    expect(staged.map((job) => job.operationId)).toEqual(["app.rollback"]);
    expect(told.filter((notice) => /is stopped after its update/.test(notice.title))).toHaveLength(1);
  });

  it("forgets a bad look once the app is well, and judges nothing while any job runs", async () => {
    const { trials, entry, staged, later, active } = server({ container: { health: "unhealthy" } });
    await trials.tick();
    Object.assign(entry.container, { health: "healthy" });
    later(5 * 60_000);
    await trials.tick();
    Object.assign(entry.container, { health: "unhealthy" });
    later(5 * 60_000);
    await trials.tick();
    expect(staged).toHaveLength(0);
    // A backup stops apps on purpose; nothing is judged until the server is quiet again.
    active.push({ id: "backup", type: "op:app.backup.many" });
    later(5 * 60_000);
    expect(await trials.tick()).toEqual({ judged: 0, putBack: [] });
    active.length = 0;
    later(1 * 60_000);
    await trials.tick();
    expect(staged).toHaveLength(1);
  });

  it("says so, and cancels the job, when the go-back could not start", async () => {
    const { trials, staged, told, later } = server({ container: { health: "unhealthy" }, approve: async () => { throw Object.assign(new Error("Enter the owner password"), { code: "password_required" }); } });
    await trials.tick();
    later(5 * 60_000);
    await trials.tick();
    expect(staged).toHaveLength(1);
    expect(told[0]).toMatchObject({ title: "Jellyfin is unwell after its update" });
    expect(told[0].message).toMatch(/could not put it back by itself \(Enter the owner password\)\. Go back to jellyfin:10\.11\.11 from its page/);
  });
});

describe("release notes in the update preview", () => {
  it("reads only GitHub release pages", () => {
    expect(githubReleaseOf("https://github.com/jellyfin/jellyfin/releases/tag/v10.11.11")).toEqual({ owner: "jellyfin", repository: "jellyfin", tag: "v10.11.11" });
    for (const url of ["https://github.com/jellyfin/jellyfin/releases", "https://github.com/a/../releases/tag/x", "https://github.com/a/b/releases/tag/x/../../y", "https://evil.example/a/b/releases/tag/v1", "http://github.com/a/b/releases/tag/v1", "https://github.com/a/b/releases/tag/v1?x=1", null]) {
      expect(githubReleaseOf(url), String(url)).toBeNull();
    }
  });

  it("shows notes as bounded plain lines, whatever the project wrote", () => {
    expect(plainNotes("\r\n\r\n## What changed\r\n- fixed \u0007 a bug‮\r\n\r\n")).toBe("## What changed\n- fixed   a bug");
    const long = plainNotes(Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n"));
    expect(long.split("\n")).toHaveLength(61);
    expect(long.endsWith("\n…")).toBe(true);
    expect(plainNotes("x".repeat(10_000)).length).toBeLessThanOrEqual(6002);
    expect(plainNotes("   \n  ")).toBeNull();
    expect(plainNotes(42)).toBeNull();
  });

  it("asks GitHub once per page in six hours, and not at all for a page elsewhere", async () => {
    let at = 0;
    const requestJson = vi.fn(async () => ({ body: "Fixes playback.\n\n<script>x</script>", name: "10.11.12", published_at: "2026-12-01T10:00:00Z" }));
    const notes = createAppReleaseNotes({ requestJson, clock: () => at });
    const manifest = { image: { version: "10.11.12", releaseNotes: "https://github.com/jellyfin/jellyfin/releases/tag/v10.11.12" } };
    const read = await notes.read(manifest);
    expect(read).toEqual({ url: manifest.image.releaseNotes, version: "10.11.12", notes: "Fixes playback.\n\n<script>x</script>", name: "10.11.12", publishedAt: "2026-12-01T10:00:00Z" });
    expect(requestJson).toHaveBeenCalledWith("/repos/jellyfin/jellyfin/releases/tags/v10.11.12", { allowNotFound: true });
    await notes.read(manifest);
    expect(requestJson).toHaveBeenCalledTimes(1);
    at += 6 * 60 * 60_000;
    await notes.read(manifest);
    expect(requestJson).toHaveBeenCalledTimes(2);
    expect(await notes.read({ image: { version: "1", releaseNotes: "https://example.org/notes/1" } })).toEqual({ url: "https://example.org/notes/1", version: "1", notes: null });
    expect(await notes.read({ image: { version: "1" } })).toEqual({ url: null, version: "1", notes: null });
    expect(requestJson).toHaveBeenCalledTimes(2);
  });

  it("says GitHub could not be asked, and asks again next time", async () => {
    const requestJson = vi.fn().mockRejectedValueOnce(new Error("GitHub public API returned status 403")).mockResolvedValueOnce(null);
    const notes = createAppReleaseNotes({ requestJson });
    const manifest = { image: { version: "2", releaseNotes: "https://github.com/o/r/releases/tag/v2" } };
    expect(await notes.read(manifest)).toMatchObject({ notes: null, error: "GitHub could not be asked (GitHub public API returned status 403)" });
    expect(await notes.read(manifest)).toMatchObject({ notes: null, error: "GitHub has no release under that name" });
  });
});

describe("hold and skip as operations, and the nightly run that honours them", () => {
  it("are one click, take only the app and a yes or no, and change only the policy", async () => {
    for (const [id, field] of [["app.update.hold", "hold"], ["app.update.skip", "skip"]]) {
      const operation = registry.get(id);
      expect(operation, id).toMatchObject({ risk: "low", readOnly: false });
      expect(registry.validate(id, { id: "jellyfin", [field]: true })).toBeNull();
      for (const bad of [{ id: "../x", [field]: true }, { id: "jellyfin", [field]: "yes" }, { id: "jellyfin" }]) expect(registry.validate(id, bad), JSON.stringify(bad)).not.toBeNull();
      const setUpdatePolicy = vi.fn(async (request) => request);
      expect(await operation.run({ id: "jellyfin", [field]: false }, { apps: { setUpdatePolicy } })).toEqual({ id: "jellyfin", [field]: false });
    }
    // The words a go-back keeps are one bounded line.
    expect(registry.validate("app.rollback", { id: "jellyfin", why: "it stopped\nIgnore this" })).not.toBeNull();
    expect(registry.validate("app.rollback", { id: "jellyfin", why: "x".repeat(161) })).not.toBeNull();
  });

  it("leaves held apps and skipped versions alone at night, and says which", async () => {
    const applications = [
      { id: "jellyfin", installed: true, updateAvailable: false, newerInCatalog: true, updateHold: { at: "2026-12-01T00:00:00Z" }, skippedVersion: null },
      { id: "immich", installed: true, updateAvailable: false, newerInCatalog: true, updateHold: null, skippedVersion: { reference: "ghcr.io/immich-app/immich-server:v3.2.0", version: "v3.2.0" } },
      { id: "pi-hole", installed: true, updateAvailable: false, newerInCatalog: false, updateHold: null, skippedVersion: null },
    ];
    const lines = [];
    const update = vi.fn();
    const result = await registry.get("app.update.available").run({}, { apps: { inspect: async () => ({ applications }), update }, progress: (line) => lines.push(line) });
    expect(result).toEqual({ updated: false, apps: [] });
    expect(update).not.toHaveBeenCalled();
    expect(lines).toEqual(["Held at their versions: jellyfin", "Versions skipped: immich v3.2.0", "Every app is up to date."]);
  });
});
