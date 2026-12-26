import { describe, it, expect } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspections, scenarios, scenarioNames, freshRest, troubleRest, app, switcher, demoLooks } from "./boxpilot-demo.mjs";
import { operationModules } from "../server/ops/index.mjs";
import { portConflicts } from "../server/remediations.mjs";
import { bindingFor } from "../server/catalog/compose.mjs";

/**
 * The demo is where every page gets looked at before it reaches a real server, so a page the demo
 * cannot show is a page nobody reviews. Worse than invisible: an operation with no fixture answers
 * `{}`, and an empty object is the exact shape that breaks code expecting a field to be there. Three
 * crashes reached a live server that way — the Logs page, the Repair Center, and the catalog's
 * configuration dialog — each on a screen that looked fine in the demo because it never rendered.
 *
 * So: whatever the interface asks for, the demo has to be able to answer.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function sourceFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(full));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)) files.push(full);
  }
  return files;
}

/** Operation ids the interface reads from: inspectOperation("x") and POSTs to /operations/x/{run,inspect}. */
async function operationsTheUiReads() {
  const ids = new Map(); // id -> the file that asks for it
  for (const file of await sourceFiles(path.join(root, "src"))) {
    const text = await readFile(file, "utf8");
    for (const match of text.matchAll(/inspectOperation<[^>]*>\("([a-z][\w.-]+)"\)/g)) ids.set(match[1], path.basename(file));
    for (const match of text.matchAll(/inspectOperation\("([a-z][\w.-]+)"\)/g)) ids.set(match[1], path.basename(file));
    for (const match of text.matchAll(/\/operations\/([a-z][\w.-]+)\/(?:run|inspect)/g)) ids.set(match[1], path.basename(file));
  }
  return ids;
}

describe("the demo can answer what the interface asks", () => {
  it("has a fixture for every read-only operation a page reads", async () => {
    const registered = new Map(operationModules.flatMap((build) => build()).map((operation) => [operation.id, operation]));
    const asked = await operationsTheUiReads();
    expect(asked.size).toBeGreaterThan(10); // the scan found something to check

    const missing = [];
    for (const [id, file] of asked) {
      const operation = registered.get(id);
      // Only read-only operations answer from the fixture table; the rest stage a job instead.
      if (!operation?.readOnly) continue;
      if (!(id in inspections)) missing.push(`${id} (read by ${file})`);
    }
    expect(missing, `these answer {} in the demo, which is the shape that breaks a page:\n  ${missing.join("\n  ")}`).toEqual([]);
  });

  it("gives the fields the interface actually reads", () => {
    // The check above catches a fixture that is missing. It cannot catch one that is present and
    // wrong, which has cost twice as much: `logs.sources` answered `{ sources: [...] }` when the
    // server returns `{ groups, units, containers }`, so the Logs page threw on a real machine
    // while looking healthy here. Fields are listed as they are relied on.
    const required = {
      "logs.sources": ["groups", "units", "containers", "dockerAvailable"],
      "host.snapshot.sources": ["sources", "mount"],
      "host.snapshot.describe": ["apps", "system", "artifact"],
      "app.config.inspect": ["compose", "env", "directory"],
      "app.models.inspect": ["available", "models"],
      "app.backup.protection": ["available", "apps"],
      "app.backups.inspect": ["backups", "directory"],
      "app.logs": ["lines"],
      "service.journal": ["lines", "unit"],
      "app.secrets": ["secrets"],
      "system.performance.inspect": ["cpu", "memory", "disks", "apps"],
      "docker.disk.inspect": ["available", "rows", "logging"],
      "app.serve.inspect": ["available", "serves"],
      "users.inspect": ["users", "sshd", "sshActive"],
      "dns.names.inspect": ["available", "platform", "records", "apps"],
      "router.inspect": ["configured", "reachable", "host"],
      "dns.blocker.verify": ["answering", "resolving", "blocking", "intercepted", "interceptorBlocking", "control", "probe"],
      "dns.blocker.clients": ["available", "platform", "clients", "self"],
      "host.snapshot.discover": ["locations", "unanswered"],
      "host.snapshot.restores": ["restores"],
      "router.leases": ["leases", "host"],
      "cloudflare.tunnel.inspect": ["connected", "account", "tunnel", "plannedTunnelName", "zones", "routes", "problem"],
      "cloudflare.tunnel.check": ["status", "connectors", "routesAtCloudflare", "checkedAt"],
    };
    const wrong = [];
    for (const [id, fields] of Object.entries(required)) {
      const fixture = inspections[id];
      if (!fixture) { wrong.push(`${id}: no fixture`); continue; }
      const absent = fields.filter((field) => !(field in fixture));
      if (absent.length) wrong.push(`${id}: missing ${absent.join(", ")}`);
    }
    expect(wrong, "a fixture whose shape disagrees with the server teaches the tests the wrong thing").toEqual([]);
  });

  it("keeps the shape of what a snapshot says it contains", () => {
    const apps = inspections["host.snapshot.inspect"].snapshots.flatMap((snapshot) => snapshot.contents?.apps ?? []);
    expect(apps.length).toBeGreaterThan(0);
    for (const field of ["id", "installed", "projectFiles", "backups"]) {
      expect(apps.every((app) => field in app), `a snapshot's app entry is missing ${field}, which the real meta records`).toBe(true);
    }
  });

  it("gives the fields the interface reads inside a list, not only at the top", () => {
    // Checking top-level keys is not enough: `app.backups.inspect` had its `backups` array, and
    // the entries in it were missing the field the dialog reads, which threw inside Array.some
    // and lost the whole dialog. The rows are what the interface actually walks over.
    const itemFields = {
      "app.backups.inspect": ["backups", ["artifact", "createdAt", "sizeBytes", "skippedVolumes", "skippedHostPaths"]],
      "app.backup.files": ["files", ["path", "sizeBytes"]],
      "host.snapshot.sources": ["sources", ["source", "root", "available", "snapshots"]],
      "app.models.inspect": ["models", ["name", "size", "bytes"]],
      "app.backup.protection": ["apps", ["id", "name", "protectable", "backups", "newestAt"]],
      "system.performance.inspect": ["apps", ["id", "state", "running", "cpuPercent", "memBytes"]],
      "users.inspect": ["users", ["name", "uid", "shell", "sudo", "keyCount"]],
      "dns.names.inspect": ["apps", ["id", "name", "port"]],
      "router.leases": ["leases", ["name", "address", "mac", "online", "reserved"]],
      "host.snapshot.discover": ["locations", ["root", "mount", "snapshots"]],
      "host.snapshot.restores": ["restores", ["name", "stagedAt", "files"]],
      "dns.blocker.clients": ["clients", ["address", "queries"]],
      "cloudflare.tunnel.inspect": ["routes", ["hostname", "url", "appId", "hostPort"]],
      // Nested one level down: the meta records what each app contributed, and the Backups page
      // reads `backups` to say how much of a restore would actually bring data back. The fixture
      // carried only `{ id }` for a long time, so that number could not be shown at all.
      "host.snapshot.inspect": ["snapshots", ["artifact", "sizeBytes", "createdAt", "contents"]],
    };
    const wrong = [];
    for (const [id, [listKey, fields]] of Object.entries(itemFields)) {
      const list = inspections[id]?.[listKey];
      if (!Array.isArray(list)) { wrong.push(`${id}.${listKey}: not a list`); continue; }
      if (list.length === 0) { wrong.push(`${id}.${listKey}: empty, so nothing is exercised`); continue; }
      const absent = fields.filter((field) => !(field in list[0]));
      if (absent.length) wrong.push(`${id}.${listKey}[0]: missing ${absent.join(", ")}`);
    }
    expect(wrong, "the interface walks these rows; a row missing a field is a crash it cannot see here").toEqual([]);
  });

  it("names a real operation in every fixture, and never answers with nothing", () => {
    const registered = new Set(operationModules.flatMap((build) => build()).map((operation) => operation.id));
    const unknown = Object.keys(inspections).filter((id) => !registered.has(id));
    expect(unknown, "fixtures for operations that no longer exist").toEqual([]);

    const empty = Object.entries(inspections)
      .filter(([, value]) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)
      .map(([id]) => id);
    expect(empty, "an empty fixture is no better than a missing one").toEqual([]);
  });
});

/**
 * The empty and broken worlds have to be the same shape as the lived-in one, or they teach exactly
 * the wrong lesson: the first hand-written pass at them blanked six pages, and every one of those
 * was the fixture being wrong rather than the page. A scenario that drops a key is not a harder
 * test, it is a different server.
 */
function shapeComplaints(expected, actual, path = "") {
  // A field the server genuinely returns as null is a real state, not a missing key.
  if (actual === null || expected === null) return [];
  if (Array.isArray(expected)) return Array.isArray(actual) ? [] : [`${path}: expected a list, got ${typeof actual}`];
  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") return [`${path}: expected an object, got ${actual === undefined ? "nothing" : typeof actual}`];
    const complaints = [];
    for (const key of Object.keys(expected)) {
      if (!(key in actual)) complaints.push(`${path}.${key} is missing`);
      else complaints.push(...shapeComplaints(expected[key], actual[key], `${path}.${key}`));
    }
    for (const key of Object.keys(actual)) if (!(key in expected)) complaints.push(`${path}.${key} is not a field the server returns`);
    return complaints;
  }
  return [];
}

describe("the empty and broken worlds are the same server", () => {
  it.each(scenarioNames.filter((name) => name !== "default"))("%s keeps every fixture's shape", (name) => {
    const complaints = [];
    for (const [id, value] of Object.entries(scenarios[name])) {
      if (!(id in inspections)) { complaints.push(`${id}: not an operation the demo answers`); continue; }
      complaints.push(...shapeComplaints(inspections[id], value, id));
    }
    expect(complaints, `the ${name} scenario disagrees with the shape the interface is built against`).toEqual([]);
  });

  it("answers every operation in every scenario, not only the default one", () => {
    const missing = [];
    for (const name of scenarioNames) {
      const table = { ...inspections, ...scenarios[name] };
      for (const id of Object.keys(inspections)) if (!table[id]) missing.push(`${name}: ${id}`);
    }
    expect(missing).toEqual([]);
  });
});

/**
 * The REST routes needed the same guard the operations have, and for the same reason: rewriting
 * them by hand for the empty world invented a `firewall` key on `/inventory` that no route returns,
 * and reshaped `/firewall/overview` into something the page does not read. Neither showed up as a
 * crash — the page simply carried on reporting a firewall that was switched on.
 *
 * This asks the real routes rather than a second copy of what they are believed to return, because
 * a second copy is the thing that drifts.
 */
describe("every job an automation or schedule points at exists", () => {
  // /jobs/:id falls back to the first job rather than 404ing, which kept the demo alive but also
  // meant a flow's step could quietly open somebody else's terminal. The ids must all be real.
  it("resolves each flow step and schedule log to its own job, with output to show", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    const body = (route) => fetch(`http://127.0.0.1:${port}/api/v1${route}`).then((response) => response.json());
    try {
      const { flows } = await body("/flows");
      const { schedules } = await body("/schedules");
      // A null entry is a step that did not run (condition not met, or it could not start): it holds its place and has no job.
      const ids = [...flows.flatMap((flow) => flow.lastJobIds.filter((entry) => entry !== null)), ...schedules.map((schedule) => schedule.lastJobId).filter(Boolean)];
      expect(ids.length).toBeGreaterThan(0);
      for (const id of ids) {
        const { job } = await body(`/jobs/${id}`);
        expect(job.id, `job ${id} fell back to another job's record`).toBe(id);
        const { output } = await body(`/jobs/${id}/output`);
        expect(output.length, `job ${id} has no transcript to show`).toBeGreaterThan(0);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("the rewritten REST routes are the same routes", () => {
  it("rewrites each one into the shape it already had", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    const body = (route, scenario) => fetch(`http://127.0.0.1:${port}/api/v1${route}`, {
      headers: { referer: `http://127.0.0.1:${port}/?scenario=${scenario}` },
    }).then((response) => response.json());

    const complaints = [];
    try {
      for (const [scenario, table] of [["fresh", freshRest], ["trouble", troubleRest]]) {
        for (const route of Object.keys(table)) {
          const [lived, rewritten] = await Promise.all([body(route, "default"), body(route, scenario)]);
          complaints.push(...shapeComplaints(lived, rewritten, `${scenario} ${route}`));
        }
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    expect(complaints, "a rewritten route that changes shape is a different server, not an emptier one").toEqual([]);
  });
});

/**
 * The Dockge port trap (2026-09-29): the demo showed Immich and Vaultwarden on the home network (every address) and served on
 * the tailnet at the same ports: Dockge's trap, drawn as a healthy server. Served apps are Tailnet
 * only now, and the trap appears where it belongs, as a finding in the trouble world's Repair.
 */
describe("the demo draws no app in Dockge's trap", () => {
  it("serves only apps published on loopback, and shows the trap in the trouble world's Repair", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    const body = (route, scenario) => fetch(`http://127.0.0.1:${port}/api/v1${route}`, { headers: { referer: `http://127.0.0.1:${port}/?scenario=${scenario}` } }).then((response) => response.json());
    try {
      const { applications } = await body("/catalog", "default");
      // What each app's compose file would publish, by the renderer's own rule, from the demo's
      // saved settings: an app with no exposure saved is on the home network. The demo's `published`
      // has to say the same.
      const derived = ({ manifest, live }) => (manifest.network === "host" ? [] : manifest.ports.map((entry) => ({
        id: entry.id, host: live.state?.values?.ports?.[entry.id] ?? entry.host, protocol: entry.protocol,
        bind: bindingFor(entry, live.state?.values?.exposure ?? "lan", { lanAddress: "0.0.0.0", tailnetAddress: null }).bind,
        fixed: Boolean(entry.fixed), web: entry.protocol === "tcp" && (entry.tailnet ?? "serve") === "serve",
      })));
      const installedApps = applications.filter((entry) => entry.live?.installed);
      for (const entry of installedApps) expect(entry.live.published, entry.manifest.id).toEqual(derived(entry));
      const apps = installedApps.map((entry) => ({ id: entry.manifest.id, name: entry.manifest.name, container: entry.live.container, published: derived(entry) }));
      expect(apps.length).toBeGreaterThan(5);
      const serves = inspections["app.serve.inspect"].serves;
      expect(serves.length).toBeGreaterThan(0);
      expect(portConflicts({ apps, serves, listeners: [] }).map((finding) => finding.title)).toEqual([]);
      const trouble = await body("/remediations", "trouble");
      expect(trouble.findings.find((finding) => finding.id === "port-conflict:uptime-kuma")).toMatchObject({ title: "Uptime Kuma cannot start: Tailscale Serve holds port 3001" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("the bar that names the world", () => {
  it("tells the page how tall it is, since its links wrap on a phone", () => {
    const script = switcher("default").match(/<div id="demo-worlds">[\s\S]*<script>([\s\S]*?)<\/script>/)[1];
    const set = {};
    const bar = { offsetHeight: 57, addEventListener: () => {} };
    const document = { getElementById: (id) => (id === "demo-worlds" ? bar : null), documentElement: { style: { setProperty: (name, value) => { set[name] = value; } } } };
    class ResizeObserver { constructor(seen) { this.seen = seen; } observe(target) { this.seen([{ target }]); } }
    new Function("document", "ResizeObserver", script)(document, ResizeObserver);
    expect(set).toEqual({ "--shell-bottom-inset": "57px" });
  });

  it("offers every look the interface has, by the name Settings gives it", async () => {
    const source = await readFile(new URL("../src/looks/looks.ts", import.meta.url), "utf8");
    const ids = [...source.matchAll(/^ {2}\{ id: "([a-z]+)", name: "/gm)].map((match) => match[1]);
    expect(ids.length).toBeGreaterThanOrEqual(14);
    expect(demoLooks.map((look) => look.id)).toEqual(ids);
    const menu = switcher("trouble").match(/<select id="demo-look"[\s\S]*?<\/select>/)[0];
    for (const look of demoLooks) expect(menu).toContain(`<option value="${look.id}">${look.name}</option>`);
    expect(menu).toContain('<option value="console">Command Center</option>');
  });

  // The bar's script with a look menu on the page, a store and a window that says what was asked of it.
  const menuOn = (stored) => {
    const script = switcher("default").match(/<div id="demo-worlds">[\s\S]*<script>([\s\S]*?)<\/script>/)[1];
    const store = new Map(Object.entries(stored));
    const menu = { value: "", listeners: {}, addEventListener(type, listener) { this.listeners[type] = listener; } };
    const bar = { offsetHeight: 40, addEventListener: () => {} };
    const window = { reloads: 0, location: { reload() { window.reloads += 1; } } };
    const document = { getElementById: (id) => ({ "demo-worlds": bar, "demo-look": menu })[id] ?? null, documentElement: { style: { setProperty: () => {} } } };
    class ResizeObserver { observe() {} }
    new Function("document", "ResizeObserver", "localStorage", "window", script)(document, ResizeObserver, { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }, window);
    return { menu, store, window };
  };

  it("shows the look this browser is in, and the interface's own default when none is stored", () => {
    expect(menuOn({ "boxpilot-look": "console" }).menu.value).toBe("console");
    expect(menuOn({}).menu.value).toBe("blend");
  });

  it("stores a look chosen from the menu as Settings stores it, and loads the page again", () => {
    const { menu, store, window } = menuOn({ "boxpilot-look": "console" });
    menu.value = "phosphor";
    menu.listeners.change();
    expect(store.get("boxpilot-look")).toBe("phosphor");
    expect(window.reloads).toBe(1);
  });

  // The first script, which runs before the page draws: the address, the store, and where it went.
  const arriveAt = (address, stored = {}) => {
    const script = switcher("default").match(/^<script>([\s\S]*?)<\/script>/)[1];
    const store = new Map(Object.entries(stored));
    const attributes = {};
    const window = { went: null, location: { href: address, replace(url) { window.went = String(url); } } };
    const document = { documentElement: { setAttribute: (name, value) => { attributes[name] = value; } } };
    new Function("document", "localStorage", "window", "URL", script)(document, { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) }, window, URL);
    return { store, window, attributes };
  };

  it("opens in the look an address asks for, and takes the look out of the address", () => {
    const { store, window } = arriveAt("https://demo.example/?view=backups&look=aqua");
    expect(store.get("boxpilot-look")).toBe("aqua");
    expect(window.went).toBe("https://demo.example/?view=backups");
    // Nothing else is decided on that load: the page it goes to makes the first-visit choices.
    expect(store.has("boxpilot-demo-defaults")).toBe(false);
  });

  it("stores no look the interface does not have, and still cleans the address", () => {
    const { store, window } = arriveAt("https://demo.example/?look=%3Cscript%3E", { "boxpilot-look": "console" });
    expect(store.get("boxpilot-look")).toBe("console");
    expect(window.went).toBe("https://demo.example/");
  });

  it("gives a first visit light mode in the app's own default look, and keeps a look that is already chosen", () => {
    const first = arriveAt("https://demo.example/");
    expect(Object.fromEntries(first.store)).toEqual({ "boxpilot-demo-defaults": "1", "boxpilot-theme": "light" });
    expect(first.attributes).toEqual({ "data-theme": "light" });
    expect(first.window.went).toBeNull();
    const chosen = arriveAt("https://demo.example/", { "boxpilot-look": "aqua" });
    expect(chosen.store.get("boxpilot-look")).toBe("aqua");
    expect(chosen.attributes["data-look"]).toBeUndefined();
  });
});

describe("the setup checklist in the demo", () => {
  it("answers in every scenario, drive checks included", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    try {
      const drives = {};
      for (const scenario of scenarioNames) {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/setup/checklist`, { headers: { referer: `http://127.0.0.1:${port}/?scenario=${scenario}` } });
        expect(response.status, scenario).toBe(200);
        drives[scenario] = (await response.json()).items.find((item) => item.id === "drive-checks");
      }
      expect(drives.default).toMatchObject({ known: true, done: true, detail: expect.stringContaining("/mnt/media, through its USB bridge") });
      expect(drives.fresh).toMatchObject({ known: true, done: false, view: "repairs" });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("Today's app cards in the demo", () => {
  it("answers that no app has figures, in every scenario, where it used to answer 404", async () => {
    const server = app.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address();
    try {
      for (const scenario of scenarioNames) {
        const response = await fetch(`http://127.0.0.1:${port}/api/v1/apps/glances`, { headers: { referer: `http://127.0.0.1:${port}/?scenario=${scenario}` } });
        expect(response.status, scenario).toBe(200);
        // The shape the page reads (src/pages/today/AppGlances.tsx): a list, and the installed apps known.
        expect(await response.json(), scenario).toEqual({ glances: [], liveKnown: true });
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
