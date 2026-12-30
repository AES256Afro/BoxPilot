import { describe, expect, it, vi } from "vitest";
import { readWindow } from "./update-window.mjs";
import { createUpdatesOverview, describeOverview, imageTag } from "./updates-overview.mjs";

const now = new Date("2026-12-23T14:10:00.000Z");
const readAt = "2026-12-23T14:00:00.000Z";
const kept = (lines) => ({ value: { lines }, readAt, error: null });
const releases = {
  node: kept([{ line: 24, newest: "24.24.0", date: "2026-12-07", npm: "11.21.3", lts: true, security: ["24.24.0"] }]), nodeSupport: kept([{ line: "24", supportedUntil: "2028-04-30" }]),
  php: kept([{ line: "8.5", newest: "8.5.14", supportedUntil: "2029-12-31" }]), python: kept([{ line: "3.14", newest: "3.14.11", supportedUntil: "2030-10-31" }]),
};
const phpLine = { line: "8.5", package: "php8.5-cli", version: "8.5.4-0ubuntu1.8", upstream: "8.5.4", candidate: "8.5.4-0ubuntu1.9", inUse: true, updates: ["php8.5-cli"], security: true };
const engine = { package: "docker-ce", version: "5:29.1.3-1~ubuntu.26.04~resolute", upstream: "29.1.3", candidate: "5:29.1.3-1~ubuntu.26.04~resolute", updates: [], security: false };
const report = (more = {}) => ({
  architecture: "x64",
  node: { boxpilot: { link: "/usr/local/bin/node", version: "24.24.0", line: 24, folder: "/opt/node-v24.24.0", managed: true, problem: null, npm: "11.21.3", globals: [] }, beside: [], kept: [], switch: null },
  php: { lines: [phpLine], offered: "8.5", offeredVersion: "2:8.5+99ubuntu1" }, python: { lines: [] }, ubuntuNode: null, docker: engine,
  packages: [{ name: "openssl", security: true }, { name: "tzdata", security: false }, { name: "php8.5-cli", security: true }], listsReadAt: "2026-12-23T13:30:00.000Z", problems: [], ...more,
});
const quiet = () => report({ packages: [], php: { lines: [{ ...phpLine, updates: [], security: false }], offered: "8.5", offeredVersion: null } });
const release = (more = {}) => ({ current: { version: "1.271.0" }, latest: { tag: "v1.271.0", version: "1.271.0", url: "https://example.test/v1.271.0" }, updateAvailable: false, checkedAt: readAt, error: null, ...more });
const manifest = (id, tag, more = {}) => ({ id, name: id[0].toUpperCase() + id.slice(1), image: { reference: `ghcr.io/example/${id}:${tag}@sha256:${"a".repeat(64)}`, version: tag }, ...more });
const live = (id, tag, more = {}) => ({ id, installed: true, installedImage: `ghcr.io/example/${id}:${tag}`, updateAvailable: false, newerInCatalog: false, updateHold: null, skippedVersion: null, ...more });
const apps = (more = {}) => ({ live: [live("wiki", "1.0")], manifests: [manifest("wiki", "1.0")], ...more });
const npm = { "npm:npm": { value: { latest: "11.21.3", node: null, lines: {} }, readAt, error: null } };
const noTools = { composer: { own: null, ubuntu: { version: null } }, pipx: { ubuntu: { version: "1.8.0-1" }, owners: [] }, problems: [] };
const withTools = (parts) => (parts.server && !parts.server.error ? { ...parts, server: { tools: noTools, toolReleases: npm, ...parts.server } } : parts);
const groupOf = (result, id) => result.groups.find((group) => group.id === id);
const overview = (parts = {}) => describeOverview({ ...withTools({ server: { report: report(), releases } }), release: release(), apps: apps(), automatic: false, schedules: [], now, ...withTools(parts) });
const row = (result, id) => result.groups.flatMap((group) => group.rows).find((entry) => entry.id === id);

describe("everything on this server that can be out of date", () => {
  it("counts a package once: PHP's own is in PHP's row, not among Ubuntu's others", () => {
    const result = overview();
    expect(row(result, "packages")).toMatchObject({ state: "behind", waiting: 2, securityCount: 1, elsewhere: 1, security: true });
    expect(row(result, "php8.5")).toMatchObject({ state: "behind", security: true, open: { view: "updates", tab: "runtimes" } });
    expect(row(result, "docker")).toMatchObject({ name: "Docker Engine", installed: "29.1.3", newest: "29.1.3", state: "current" });
    expect(result.counts).toEqual({ behind: 2, held: 0, unknown: 0, current: 5, total: 7, security: 2 });
    // What waits comes first.
    expect(result.groups[0].rows.map((entry) => entry.state)).toEqual(["behind", "behind", "current", "current", "current"]);
  });

  it("is all up to date only when every part was read", () => {
    const fine = { server: { report: quiet(), releases } };
    expect(overview(fine).counts).toMatchObject({ behind: 0, unknown: 0, current: 7 });
    expect(overview({ ...fine, server: { error: "the admin service is not answering" } }).counts).toMatchObject({ unknown: 1 });
    expect(row(overview({ ...fine, apps: { error: "timed out" } }), "apps")).toMatchObject({ state: "unknown", reason: "The installed apps could not be read: timed out" });
    expect(row(overview({ ...fine, release: release({ latest: null, error: "it answered 503" }) }), "boxpilot")).toMatchObject({ state: "unknown", reason: "GitHub could not be read: it answered 503" });
    const stale = overview({ server: { report: { ...quiet(), listsReadAt: "2026-12-21T06:00:00.000Z" }, releases } });
    expect(["packages", "php8.5", "docker"].map((id) => row(stale, id).state)).toEqual(["unknown", "unknown", "unknown"]);
    const refused = overview({ server: { report: { ...quiet(), problems: [{ source: "lists", message: "Ubuntu's package lists could not be read: no route" }] }, releases } });
    expect(row(refused, "packages")).toMatchObject({ state: "unknown", reason: expect.stringContaining("no route") });
  });

  it("shows apps behind, held and skipped, each with why and where to act", () => {
    const newer = { newerInCatalog: true };
    const result = overview({ apps: {
      live: [live("photos", "2.4.0", { ...newer, updateAvailable: true }), live("dns", "2026.10.0", { ...newer, updateHold: { at: readAt } }), live("feeds", "1.0", { ...newer, skippedVersion: { version: "1.1", why: "it did not become healthy" } }), live("wiki", "1.0", { updateHold: { at: readAt } })],
      manifests: [manifest("photos", "2.5.0"), manifest("dns", "2026.12.1"), manifest("feeds", "1.1"), manifest("wiki", "1.0"), manifest("unused", "1")],
    } });
    expect(row(result, "app:photos")).toMatchObject({ name: "Photos", state: "behind", installed: "2.4.0", newest: "2.5.0", next: { by: "you" }, open: { view: "catalog", app: "photos" } });
    expect(row(result, "app:dns")).toMatchObject({ state: "held", reason: "You hold it at its version", next: null });
    expect(row(result, "app:feeds")).toMatchObject({ state: "held", reason: "BoxPilot skips 1.1: it did not become healthy" });
    // Held with nothing newer is simply up to date.
    expect(row(result, "app:wiki").state).toBe("current");
    expect(row(result, "app:unused")).toBeUndefined();
  });

  it("names the helper container that moves when an app's own version stays, and counts its tries by the image", () => {
    const parts = (to) => ({ newerInCatalog: true, partsOnly: true, container: { running: true }, imageMoves: [{ service: "cache", from: "valkey:9.1.1", to }] });
    const window = readWindow({ getSetting: (_key, fallback) => fallback });
    const seen = (more, extra = {}) => overview({ window: { ...window, enabled: true, kinds: ["apps"] }, ...extra, apps: { live: [live("photos", "2.4.0", { ...parts("valkey:9.1.5"), ...more })], manifests: [manifest("photos", "2.4.0")] } });
    const waiting = seen({ updateAvailable: true });
    expect(row(waiting, "app:photos")).toMatchObject({ state: "behind", installed: "2.4.0", newest: "2.4.0", reason: "An update of its cache waits", window: { runs: true } });
    // The night's summary says "Photos", not "Photos 2.4.0 to 2.4.0".
    expect(waiting.plan).toEqual([expect.objectContaining({ id: "app:photos", from: null, to: null, keys: ["app:photos@cache=valkey:9.1.5"] })]);
    // A run the owner starts counts the same tries, and names the image, so that a later one is not taken for it.
    expect(waiting.choices.filter((item) => item.kind === "app")).toEqual([expect.objectContaining({ id: "app:photos", from: null, to: "cache 9.1.5", keys: ["app:photos@cache=valkey:9.1.5"] })]);
    expect(row(waiting, "app:photos")).toMatchObject({ step: "patch", parts: [{ name: "cache", from: "9.1.1", to: "9.1.5" }] });
    expect(row(seen(parts("valkey:10.0.0")), "app:photos").step).toBe("major");
    // Two tries of the app's version, or of an earlier image of its cache, say nothing about this one.
    expect(seen({}, { tries: { "app:photos@2.4.0": { count: 2 }, "app:photos@cache=valkey:9.1.4": { count: 2 } } }).plan).toHaveLength(1);
    expect(seen({}, { tries: { "app:photos@cache=valkey:9.1.5": { count: 2 } } }).plan).toEqual([]);
    expect(row(seen({ skippedVersion: { version: "2.4.0", why: "you chose to skip it" } }), "app:photos").reason).toBe("You skipped an update of its cache");
    expect(row(seen({ skippedVersion: { version: "2.4.0", why: "the update failed" } }), "app:photos").reason).toBe("BoxPilot skips an update of its cache: the update failed");
    expect(row(seen({ updateHold: { at: readAt } }), "app:photos").reason).toBe("You hold it at its version");
  });

  it("lists the tools with the same states as Runtimes, and those of people only for who may see them", () => {
    const owners = [{ owner: "alex", tools: [{ venv: "cowsay", name: "cowsay", version: "6.0", pinned: false, python: "3.14.4", fromPypi: true, apps: [] }] }];
    const server = { report: report({ packages: [{ name: "composer", security: false }] }), releases, toolReleases: { ...npm, "pypi:cowsay": { value: { latest: "6.1", python: null }, readAt, error: null } }, tools: { ...noTools, composer: { own: null, ubuntu: { version: "2.9.5-1", upstream: "2.9.5", candidate: "2.9.6-1" } }, pipx: { ...noTools.pipx, owners } } };
    const result = overview({ server });
    expect(row(result, "tool:pipx:alex:cowsay")).toMatchObject({ kind: "tool", state: "behind", installed: "6.0", newest: "6.1", next: { by: "you" }, open: { view: "updates", tab: "runtimes" } });
    // Composer from Ubuntu is one waiting package: in its own row, not among the others.
    expect(row(result, "tool:composer")).toMatchObject({ state: "behind", installed: "2.9.5-1" });
    expect(row(result, "packages")).toMatchObject({ waiting: 0, elsewhere: 1 });
    expect(JSON.stringify(overview({ server, people: false }))).not.toContain("cowsay");
    expect(row(overview({ server: { ...server, tools: { error: "timed out" } } }), "tools")).toMatchObject({ state: "unknown", reason: "They could not be read: timed out" });
  });

  it("adds the owner's repositories and websites to the counts, and says nothing of them to anybody else", () => {
    const github = { readAt, error: null, data: { repositories: [{ name: "example-org/recipes", url: "https://github.com/example-org/recipes", problems: [], pulls: [{ number: 1, title: "Bump a", from: "1.0.0", to: "1.0.1", count: 1, checks: "passing" }], alerts: { count: 1, off: false }, lists: [], config: null, looked: null, merge: {}, head: null }] } };
    const result = overview({ sources: { github, cloudflare: null, saved: { github: true, cloudflare: false }, links: {}, running: true } });
    expect(row(result, "repository:example-org/recipes")).toMatchObject({ state: "behind", security: true, waiting: 1 });
    expect(result.counts.total).toBe(overview().counts.total + 1);
    expect(result).toMatchObject({ connect: ["cloudflare"], running: true });
    expect(overview()).not.toHaveProperty("connect");
  });

  it("names an app of the owner's own apart: nobody looked for a newer one", () => {
    const own = { live: [live("mine", "1.0"), live("other", "1.0", { newerInCatalog: true, updateAvailable: true })], manifests: [manifest("mine", "1.0", { source: "private" }), manifest("other", "1.1", { source: "private" })] };
    const result = overview({ apps: own });
    expect(groupOf(result, "apps").unwatched).toEqual([{ id: "mine", name: "Mine" }]);
    expect(groupOf(result, "apps").rows.map((entry) => [entry.id, entry.state])).toEqual([["app:other", "behind"]]);
  });

  it("says what happens by itself, from the settings and schedules that do it", () => {
    const due = { live: [live("photos", "2.4.0", { newerInCatalog: true, updateAvailable: true }), live("wiki", "1.0", { newerInCatalog: true, updateAvailable: true })], manifests: [manifest("photos", "2.5.0"), manifest("wiki", "1.1")] };
    const nightly = { enabled: true, operationId: "app.update.available", parameters: { exclude: ["wiki"] }, frequency: "daily", hour: 4, minute: 0 };
    const result = overview({ apps: due, automatic: true, schedules: [nightly] });
    expect(row(result, "app:photos").next).toEqual({ by: "itself", when: "daily at 04:00", only: null });
    expect(row(result, "app:wiki").next.by).toBe("you");
    // Ubuntu's own nightly run takes the security ones only.
    expect(row(result, "packages").next).toEqual({ by: "itself", when: "every night", only: "security" });
    expect(row(overview({ apps: due, schedules: [{ ...nightly, enabled: false }] }), "app:photos").next.by).toBe("you");
    expect(row(overview({ automatic: true, schedules: [{ enabled: true, operationId: "apt.upgrade", parameters: {}, frequency: "weekly", weekday: 0, hour: 5, minute: 30 }] }), "packages").next).toEqual({ by: "itself", when: "Sundays at 05:30", only: null });
  });

  it("says on each row what the update window does with it, and lists what it would install", () => {
    const patch = (id, from, to) => live(id, from, { newerInCatalog: true, updateAvailable: true, container: { running: true }, imageMoves: [{ service: id, from: `ghcr.io/example/${id}:${from}`, to: `ghcr.io/example/${id}:${to}` }] });
    const window = { enabled: true, startsAt: "04:30", endsAt: "06:30", kinds: ["security", "tools", "apps", "node"], by: "alex", since: null };
    const globals = [{ name: "typescript", version: "6.0.2" }, { name: "eslint", version: "10.1.0" }];
    const seen = "2026-12-01T00:00:00.000Z";
    const server = {
      report: report({ node: { ...report().node, boxpilot: { ...report().node.boxpilot, version: "24.23.0", globals } }, docker: { ...engine, updates: ["docker-ce"], security: true }, packages: [{ name: "openssl", version: "3.5.6", security: true }, { name: "docker-ce", version: "5:30", security: true }, { name: "tzdata", version: "1", security: false }] }), releases,
      toolReleases: { ...npm, "npm:typescript": { value: { latest: "6.0.4", node: null, lines: {} }, seen: { "6.0.4": seen }, readAt, error: null }, "npm:eslint": { value: { latest: "10.1.1", node: null, lines: {} }, seen: { "10.1.1": readAt }, readAt, error: null } },
    };
    const parts = { server, window, apps: { live: [patch("photos", "2.4.0", "2.4.1"), patch("wiki", "1.0.0", "1.1.0")], manifests: [manifest("photos", "2.4.1"), manifest("wiki", "1.1.0")] } };
    const result = overview(parts);
    expect(result.plan.map((item) => item.id)).toEqual(["security", "tool:npm:boxpilot:typescript", "app:photos", "node"]);
    // Docker's own security update is not among Ubuntu's: it would restart every app.
    expect(result.plan[0].parameters).toEqual({ packages: ["openssl"] });
    expect(result.plan[2]).toMatchObject({ operationId: "app.update", parameters: { id: "photos", checkpoint: true } });
    expect(row(result, "app:photos").next).toEqual({ by: "window", when: "04:30", only: null });
    expect(row(result, "app:wiki")).toMatchObject({ next: { by: "you" }, window: { runs: false, why: expect.stringContaining("minor version") } });
    expect(row(result, "tool:npm:boxpilot:eslint")).toMatchObject({ next: { by: "window" }, window: { runs: true, from: "2026-12-26T14:00:00.000Z" } });
    expect(row(result, "packages").next).toMatchObject({ by: "window", only: "security" });
    expect(row(result, "docker").window.runs).toBe(false);
    // Off, the rows still say what it would do, and the owner does it.
    const off = overview({ ...parts, window: { ...window, enabled: false } });
    expect(row(off, "app:photos")).toMatchObject({ next: { by: "you" }, window: { runs: true } });
    expect(off.window).toEqual({ enabled: false, startsAt: "04:30", endsAt: "06:30" });
  });

  it("gives each row that is behind its operation, and lists them in the order a run takes them", () => {
    const newer = { newerInCatalog: true };
    const docker = { ...engine, candidate: "5:29.2.0-1~ubuntu.26.04~resolute", updates: ["docker-ce", "containerd.io"] };
    const result = overview({
      server: { report: report({ docker, packages: [...report().packages, { name: "docker-ce", security: false }, { name: "containerd.io", security: false }] }), releases },
      release: release({ latest: { tag: "v1.272.0", version: "1.272.0", url: "https://example.test/v1.272.0" } }), window: readWindow({ getSetting: () => null }),
      apps: { live: [live("photos", "2.4.0", newer), live("dns", "2026.10.0", { ...newer, updateHold: { at: readAt } })], manifests: [manifest("photos", "2.5.0"), manifest("dns", "2026.12.1")] },
    });
    expect(row(result, "packages").move).toEqual({ operationId: "apt.upgrade", parameters: { packages: ["openssl", "tzdata"] } });
    expect(row(result, "docker").move).toEqual({ operationId: "apt.upgrade", parameters: { packages: ["docker-ce", "containerd.io"] } });
    expect(row(result, "boxpilot").move).toEqual({ operationId: "system.update", parameters: { tag: "v1.272.0" } });
    expect(row(result, "app:photos").move).toMatchObject({ operationId: "app.update", parameters: { id: "photos", checkpoint: true } });
    expect(row(result, "app:dns").move).toBeUndefined();
    // BoxPilot's own update takes a password, so a run leaves it out; what is held back is the owner's to let go.
    expect(result.choices.map((item) => item.id)).toEqual(["packages", "php8.5", "docker", "app:photos"]);
  });

  it("says when nobody can vouch for newer app versions, once and not on every app", () => {
    const pins = { readAt, error: null, publishedAt: "2026-12-23T09:30:00.000Z" };
    const listRow = (more) => row(overview({ pins: { ...pins, ...more } }), "app-versions");
    expect(overview({ pins }).read.apps).toBe(readAt);
    expect(listRow({})).toBeUndefined();
    expect(row(overview({ pins: {} }), "app-versions")).toMatchObject({ state: "unknown", reason: "The list of newer app versions has not been read yet" });
    expect(listRow({ error: "GitHub answered 503" })).toMatchObject({ state: "unknown", reason: "The list of newer app versions could not be read: GitHub answered 503", open: { view: "catalog" } });
    // The read works, and the workflow behind it stopped.
    expect(listRow({ publishedAt: "2026-12-19T09:30:00.000Z" })).toMatchObject({ state: "unknown", reason: "The list of newer app versions was last published on 2026-12-19" });
    // A server with a release key refuses an unsigned list because its owner set the key.
    expect(listRow({ error: "the list carries no signature, and this server takes only what your release key signed" })).toMatchObject({ state: "held", problemUrl: expect.stringContaining("#signed-releases") });
    expect(row(overview({ pins: { ...pins, error: "no route" } }), "app:wiki").state).toBe("current");
    // With no catalog app installed there is nothing to compare.
    expect(row(overview({ pins: {}, apps: { live: [], manifests: [] } }), "app-versions")).toBeUndefined();
  });

  it("holds an app back whose new version needs settings from a newer BoxPilot", () => {
    const past = overview({ apps: { live: [live("voice", "1.6.870", { pastCatalog: { version: "1.5.939" } })], manifests: [manifest("voice", "1.5.939")] } });
    expect(row(past, "app:voice")).toMatchObject({ state: "held", installed: "1.6.870", newest: "1.5.939", next: null, reason: expect.stringContaining("It is past 1.5.939") });
    const waiting = { waiting: { version: "2.0" } };
    const result = overview({ apps: { live: [live("wiki", "1.0"), live("photos", "2.4.0", { newerInCatalog: true })], manifests: [manifest("wiki", "1.0", waiting), manifest("photos", "2.5.0", waiting)] } });
    expect(row(result, "app:wiki")).toMatchObject({ state: "held", installed: "1.0", newest: "2.0", needs: "boxpilot", next: null, reason: "2.0 needs settings that come with an update of BoxPilot", open: { view: "catalog", app: "wiki" } });
    // One that can move now does that first.
    expect(row(result, "app:photos")).toMatchObject({ state: "behind", newest: "2.5.0" });
  });

  it("shows a newer BoxPilot as behind", () => {
    const behind = release({ latest: { tag: "v1.272.0", version: "1.272.0", url: "https://example.test/v1.272.0" } });
    expect(row(overview({ release: behind }), "boxpilot")).toMatchObject({ state: "behind", newest: "1.272.0", open: { view: "system", tab: "updates" } });
    expect(overview().catalog).toEqual({ version: "1.271.0" });
  });

  it("reads an image's tag past a registry's port and a digest", () => {
    expect(imageTag(`localhost:5000/team/app:1.2@sha256:${"b".repeat(64)}`)).toBe("1.2");
    expect(imageTag("localhost:5000/team/app")).toBeNull();
    expect(imageTag(null)).toBeNull();
  });
});

describe("reading everything", () => {
  const service = ({ look = async () => ({ report: report(), releases }), inspect = async () => release(), request = null, lists = null, pins = null } = {}) => createUpdatesOverview(/** @type {any} */ ({
    pins,
    now: () => now, runtimes: { look }, releaseUpdates: { inspect }, catalogService: { all: async () => ({ manifests: [manifest("wiki", "1.0")] }) }, store: { listSchedules: () => [], getSetting: (_key, fallback) => fallback }, lists,
    helper: { request: request ?? (async (operation) => (operation === "app.inspect" ? { applications: [live("wiki", "1.0")] } : { enabled: true })) },
  }));

  it("answers with the parts that were read when another failed", async () => {
    const result = await service({ request: async (operation) => { throw new Error(`${operation} timed out`); } }).inspect();
    expect(row(result, "apps").reason).toContain("app.inspect timed out");
    expect(row(result, "packages")).toMatchObject({ state: "behind", next: { by: "you" } });
    expect(row(await service({ look: async () => { throw new Error("no socket"); } }).inspect(), "server").reason).toContain("no socket");
  });

  it("keeps saying BoxPilot is behind when a later check of GitHub fails", async () => {
    const answers = [release({ latest: { version: "1.272.0", url: "https://example.test/v1.272.0" } }), release({ latest: null, error: "it answered 503" })];
    const overviewOf = service({ inspect: async () => answers.shift() });
    expect(row(await overviewOf.inspect(), "boxpilot").state).toBe("behind");
    expect(row(await overviewOf.inspect(), "boxpilot")).toMatchObject({ state: "behind", newest: "1.272.0" });
  });

  it("reads the newer app versions too when somebody asked", async () => {
    let last = {};
    const pins = { ask: vi.fn(async () => { last = { readAt, error: null, publishedAt: readAt }; }), last: () => last };
    const asked = service({ pins });
    expect(row(await asked.inspect(), "app-versions").state).toBe("unknown");
    expect(row(await asked.inspect({ refresh: true }), "app-versions")).toBeUndefined();
    expect(pins.ask).toHaveBeenCalledOnce();
  });

  it("reads Ubuntu's lists first when somebody asked", async () => {
    const said = [];
    const lists = { ask: vi.fn(async () => { said.push("lists"); }) };
    const asked = service({ lists, look: async (options) => { said.push(options); return { report: report(), releases }; } });
    await asked.inspect();
    await asked.inspect({ refresh: true });
    expect(said).toEqual([{ refresh: false }, "lists", { refresh: true }]);
  });
});
