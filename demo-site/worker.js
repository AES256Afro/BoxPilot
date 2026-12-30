/**
 * BoxPilot's demo, served without a server.
 *
 * The demo is normally an Express app that reads the catalog off disk and answers three different
 * worlds depending on the page asking. Every one of those answers is fixed, so `demo-bundle.mjs`
 * asks the real demo for all of them and writes them down; this serves what it wrote.
 *
 * It mirrors the demo's behaviour rather than improving on it, including the 404 for anything not
 * part of it, because the interface is built to tolerate exactly that and a friendlier answer here
 * would make the hosted copy behave differently from the one used for review.
 *
 * There is no data here belonging to anybody. Every value is invented. It is open to anyone with
 * the link (the password that gated it from v1.155.0 came off on 2026-10-12, at the owner's word);
 * search engines and AI crawlers are still asked to keep out, by robots.txt and on every answer.
 */

/** Asks search engines and AI crawlers to keep out of everything. */
export const noIndex = { "x-robots-tag": "noindex, nofollow, noarchive, nosnippet, noai, noimageai" };

const API = "/api/v1";
const auditRefusal = "The demo does not run the audit: these results come from a made-up Cloudflare account and made-up repositories.";
const runRefusal = "The demo installs nothing: this server, its repositories and its websites are made up";
let cached = null;

async function bundle(env) {
  if (cached) return cached;
  const response = await env.ASSETS.fetch(new Request("https://demo.invalid/demo-data.json"));
  cached = await response.json();
  return cached;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

/** Which world the page asking belongs to, taken from its own URL exactly as the demo does. */
function scenarioOf(request, worlds) {
  const referer = request.headers.get("referer");
  try {
    const name = new URL(referer ?? "").searchParams.get("scenario");
    return worlds.includes(name) ? name : "default";
  } catch { return "default"; }
}

/** An LVM snapshot's own name, out of its device path. */
const snapshotName = ({ path }) => {
  const base = String(path ?? "").split("/").pop();
  const index = base.search(/(?<!-)-(?!-)/);
  return (index >= 0 ? base.slice(index + 1) : base).replaceAll("--", "-");
};

/** The typed confirmations that are more than a parameter filled in. worker.test.mjs holds every one to the product's. */
const confirmations = {
  "app.backup.restore": ({ id, allowCompose }) => (allowCompose ? `allow ${id}` : null),
  "host.snapshot.restore": ({ allowCompose }) => {
    const apps = allowCompose && typeof allowCompose === "object" ? Object.keys(allowCompose).sort() : [];
    return apps.length ? `allow ${apps.join(" ")}` : "restore";
  },
  "storage.lvm.snapshot.delete": snapshotName,
  "storage.lvm.snapshot.rollback": snapshotName,
  "system.update.signer.set": ({ publicKey }) => (publicKey ? "require signed releases" : "stop checking signatures"),
  "vm.backup.snapshot.forget": ({ snapshotId }) => String(snapshotId ?? "").slice(0, 8),
};

/** A job staged at the operation's own tier, with what approving it asks, as the demo server answers. */
function stage(id, operation, parameters) {
  const tier = operation?.risk ?? "high";
  const confirmText = Object.hasOwn(confirmations, id) ? confirmations[id](parameters)
    : operation?.confirm?.replace(/\{(\w+)\}/g, (_match, name) => String(parameters[name] ?? ""));
  return {
    job: { id: "demo-job", type: `op:${id}`, title: operation?.title ?? id, state: "awaiting_approval", risk: tier, error: null, result: null, parameters, steps: [], approvals: [], createdAt: new Date().toISOString(), recovery: { reason: operation?.description ?? "" } },
    approval: { tier, passwordRequired: tier === "high", elevated: false, mode: "tiered", reason: "demo: jobs never run here", confirmText: confirmText || null, expiresAt: null, expired: false },
  };
}

async function api(request, env, url) {
  const data = await bundle(env);
  const worlds = Object.keys(data.scenarios);
  const world = data.scenarios[scenarioOf(request, worlds)];
  const route = url.pathname.slice(API.length) || "/";

  const operation = route.match(/^\/operations\/([a-z][\w.-]+)\/(inspect|run)$/);
  if (operation) {
    // Own properties only: "__proto__" and "constructor" are not demo operations, however they
    // match the pattern, and looking them up on a plain object would answer 200 with junk.
    const result = Object.hasOwn(world.operations, operation[1]) ? world.operations[operation[1]] : undefined;
    if (result === undefined) return json({ error: "Not in the demo", code: "demo_missing" }, 404);
    return json({ operation: operation[1], result });
  }

  // Staging a job is answered the way the demo answers it: nothing here ever runs.
  const staged = route.match(/^\/operations\/([a-z][\w.-]+)\/jobs$/);
  if (staged && request.method === "POST") {
    const operation = Object.hasOwn(data.staged, staged[1]) ? data.staged[staged[1]] : null;
    const body = await request.json().catch(() => null);
    return json(stage(staged[1], operation, body?.parameters ?? {}), 201);
  }
  if (route === "/auth/logout" && request.method === "POST") return json({ ok: true });
  // The audit's results are made up (scripts/demo-audit.mjs): running it or changing it is refused, as the demo server does.
  if (route === "/account-audit/run" && request.method === "POST") return json({ started: false, running: false, reason: auditRefusal }, 409);
  // "Update everything" is refused in the words of scripts/demo-update-window.mjs.
  if ((route === "/updates/run" || route === "/updates/run/stop") && request.method === "POST") return json({ error: runRefusal, code: "run_refused" }, 409);
  if (route === "/account-audit/settings" && request.method === "PUT") return json({ error: auditRefusal, code: "demo_audit" }, 409);
  if (route === "/catalog" || route.startsWith("/catalog/")) {
    if (route.endsWith("/precheck") && request.method === "POST") return json({ ok: true, errors: [], conflicts: [] });
  }

  const body = Object.hasOwn(world.rest, route) ? world.rest[route] : undefined;
  if (body !== undefined) return json(body);
  return json({ error: "Not part of the demo", code: "demo_missing" }, 404);
}

/** The same answer, marked for search engines and AI crawlers to leave alone. */
function marked(response) {
  const copy = new Response(response.body, response);
  for (const [name, value] of Object.entries(noIndex)) copy.headers.set(name, value);
  return copy;
}

export default {
  async fetch(request, env) {
    return marked(await serve(request, env));
  },
};

async function serve(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain; charset=utf-8" } });
  // The unlock form of the password that used to gate the demo: a stale bookmark or a form still
  // open in a tab lands on the demo itself.
  if (url.pathname === "/__unlock") return Response.redirect(new URL("/", url).toString(), 303);
  if (url.pathname === API || url.pathname.startsWith(`${API}/`)) return api(request, env, url);

  // The looks' mockups (docs/design-directions/05-looks.html), a page of their own beside the
  // app: with a trailing slash, so its pictures (05-looks/…) resolve inside /mockups/.
  if (url.pathname === "/mockups") return Response.redirect(new URL("/mockups/", url).toString(), 308);
  if (url.pathname === "/mockups/") return env.ASSETS.fetch(new Request(new URL("/mockups/index.html", url).toString()));

  // Anything with a file extension is a real asset; everything else is a view of the single-page
  // app, including "/" itself, and has to come back as the shell with the world bar in it.
  const looksLikeAFile = /\.[a-z0-9]+$/i.test(url.pathname);
  if (looksLikeAFile) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) return asset;
  }

  const data = await bundle(env);
  const worlds = Object.keys(data.scenarios);
  const name = worlds.includes(url.searchParams.get("scenario")) ? url.searchParams.get("scenario") : "default";
  const shell = await env.ASSETS.fetch(new Request(new URL("/index.html", url).toString()));
  const html = (await shell.text()).replace("</body>", `${data.scenarios[name].switcher}</body>`);
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
