/**
 * The demo's update window: the product's own code over made-up nights, one state per world.
 * Default has it on with a week behind it, "trouble" has a night that went wrong, and "fresh" has
 * it off, so the page offers it. A change made in the demo holds until the demo stops.
 */
import { createUpdateNights } from "../server/update-nights.mjs";

const owner = { id: "owner-demo", username: "alex", role: "owner" };
const minute = 60_000;

function nightAt(days, now) {
  const start = new Date(now.getTime());
  start.setHours(4, 30, 0, 0);
  if (start.getTime() + 120 * minute > now.getTime()) start.setDate(start.getDate() - 1);
  start.setDate(start.getDate() - days);
  return start;
}

function night(days, now, { done = [], left = [], stopped = null } = {}) {
  const start = nightAt(days, now);
  const at = (minutes) => new Date(start.getTime() + minutes * minute).toISOString();
  return {
    key: start.toISOString(), openedAt: at(0), closedAt: at(done.length * 6 + 1), running: null, waitingFor: null, stopped,
    done: done.map((entry, index) => ({ where: null, from: null, to: null, count: null, result: "updated", reason: null, jobId: null, at: at(index * 6 + 4), ...entry })), left,
  };
}

const security = (count) => ({ id: "security", kind: "security", name: "Ubuntu's security updates", count });
const app = (name, from, to, more = {}) => ({ id: `app:${name.toLowerCase()}`, kind: "apps", name, from, to, ...more });
const tool = (name, from, to, where = "Node.js 24") => ({ id: `tool:npm:boxpilot:${name}`, kind: "tools", name, where, from, to });

const worlds = {
  default: (now) => [
    night(0, now, { done: [security(2), tool("npm", "11.16.4", "11.17.0"), app("Homepage", "1.13.1", "1.13.2")] }),
    night(1, now),
    night(2, now, { done: [{ id: "node26", kind: "node", name: "Node.js 26", from: "26.15.0", to: "26.15.1" }] }),
    night(3, now, { stopped: "Back up application data is running", left: [{ ...app("ntfy", "2.25.0", "2.25.1"), where: null, count: null }] }),
    night(4, now, { done: [security(1)] }),
    night(5, now),
    night(6, now, { done: [app("Scrutiny", "1.9.0", "1.9.1"), tool("pnpm", "11.1.9", "11.2.0")] }),
  ],
  trouble: (now) => [
    night(0, now, { done: [security(3), app("Immich", "2.3.0", "2.3.1", { result: "failed", reason: "The update failed and the previous image was restored: immich did not become healthy in 5 minutes" })] }),
    night(1, now, { stopped: "The system disk is nearly full", left: [{ ...security(3), where: null, from: null, to: null }] }),
  ],
  fresh: () => [],
};

export function demoUpdateWindow({ world = "default", now = () => new Date() } = {}) {
  const nights = (worlds[world] ?? worlds.default)(now());
  const settings = new Map(Object.entries({
    updateWindow: world === "fresh" ? null : { enabled: true, startsAt: "04:30", endsAt: "06:30", kinds: ["security", "tools", "apps", "node", "repositories"], by: owner.id, since: nights.at(-1).openedAt },
    updateNights: { open: null, nights },
  }));
  const store = {
    getSetting: (key, fallback) => settings.get(key) ?? fallback, setSetting: (key, value) => { settings.set(key, value); },
    findOwnerById: (id) => (id === owner.id ? owner : null), recordAudit: () => {},
  };
  // Never started: the demo has nothing to install.
  const nightly = createUpdateNights(/** @type {any} */ ({ store, now }));
  return { store, status: nightly.status, change: (patch) => nightly.change(patch, owner.id) };
}

/** What the demo says when asked to update something. */
export const demoRunRefusal = "The demo installs nothing: this server, its repositories and its websites are made up";

const inShop = (number, name, from, to, step, more) => ({ repository: "example-org/web-shop", number, title: `Bump ${name} from ${from} to ${to}`, url: `https://github.com/example-org/web-shop/pull/${number}`, package: name, from, to, count: 1, step, unchecked: false, reason: null, page: null, ...more });

/**
 * GET /updates/run for one world: a run that ended this morning, one that is under way in
 * "trouble", and none in "fresh".
 */
export function demoUpdateRun({ world = "default", now = new Date() } = {}) {
  if (world === "fresh") return { server: null, repositories: null };
  const at = (minutes) => new Date(now.getTime() - minutes * minute).toISOString();
  const item = (entry) => ({ where: null, from: null, to: null, count: null, ...entry });
  const done = (entry, minutes, more = {}) => ({ ...item(entry), result: "updated", reason: null, jobId: null, at: at(minutes), ...more });
  const [updates, films, papers] = [{ id: "packages", kind: "packages", name: "Ubuntu packages", count: 6 }, app("Jellyfin", "10.11.10", "10.11.11"), app("Paperless", "2.20.1", "2.20.3")];
  if (world === "trouble") {
    return {
      server: { manual: true, key: at(9), openedAt: at(9), closedAt: null, running: { ...item(films), jobId: null, at: at(1) }, waitingFor: null, stopped: null, stopping: false, wanted: [updates, films, papers].map(item), done: [done(updates, 4)], left: [] },
      repositories: null,
    };
  }
  return {
    server: { manual: true, key: at(190), openedAt: at(190), closedAt: at(171), running: null, waitingFor: null, stopped: null, stopping: false, wanted: [updates, papers].map(item), done: [done(updates, 186), done(papers, 172)], left: [] },
    repositories: {
      open: false, startedAt: at(190), closedAt: at(150), nextAt: at(150), stopped: null, stopping: false, running: null, rounds: 4, nightly: false, setup: [],
      items: [
        inShop(39, "zod", "4.1.12", "4.1.13", "patch", { state: "merged", lookedAt: at(182) }),
        inShop(42, "vite", "7.3.1", "8.0.0", "major", { state: "failing", reason: "The check test fails, also after it ran again", page: "https://github.com/example-org/web-shop/actions/runs/2", lookedAt: at(150), mayPass: false, log: "FAIL test/build.test.js > builds the shop\nError: [vite] config.build.rollupOptions is no longer read, use config.build.rolldownOptions\nTests  1 failed | 41 passed (42)" }),
        { repository: "example-org/recipes", number: 18, title: "Bump marked from 17.0.1 to 17.0.2", url: "https://github.com/example-org/recipes/pull/18", package: "marked", from: "17.0.1", to: "17.0.2", count: 1, step: "patch", unchecked: false, state: "failing", reason: "The check links fails at \"Check the links\". It fails on main too, so this update is not the cause", page: "https://github.com/example-org/recipes/actions/runs/7", log: "Error: 404 https://old.example/spoons", mayPass: true, lookedAt: at(150) },
      ],
      sites: [{ site: "pages:a1b2c3d4e5f60718293a4b5c6d7e8f90:recipes", name: "recipes.example", repository: "example-org/recipes", way: "pages", workflow: null, state: "done", reason: null, page: null, lookedAt: at(152) }],
    },
  };
}
