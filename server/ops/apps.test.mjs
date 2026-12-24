import { describe, expect, it, vi } from "vitest";
import { checkpointCeilingMs } from "../app-helper.mjs";
import { aggregateAppStats, appOperations, parseDockerStats, parseServeStatus, serveTailnetOnly, servesThisApp } from "./apps.mjs";
import { validateParameters } from "./registry.mjs";

const operations = Object.fromEntries(appOperations().map((operation) => [operation.id, operation]));

describe("operations that take a checkpoint first", () => {
  // A checkpoint is a whole app backup. With a 15- or 40-minute budget, a 60-minute archive alone
  // outlasted the job: it was recorded failed ("may still be running") while the helper finished
  // the backup, and then the change, with nobody watching.
  const minutes = (value) => value * 60_000;
  const ownSteps = { "app.update": minutes(40), "app.rollback": minutes(40), "app.reconfigure": minutes(15), "app.compose.edit": minutes(20), "app.backup.restore-path": minutes(60), "app.backup.restore": minutes(90) };

  it("budget the checkpoint's whole ceiling on top of their own steps", () => {
    expect(checkpointCeilingMs).toBeGreaterThanOrEqual(minutes(60));
    for (const [id, own] of Object.entries(ownSteps)) expect(operations[id].timeoutMs, id).toBeGreaterThanOrEqual(checkpointCeilingMs + own);
  });

  it("still offer more time where they did, as several times the larger budget", () => {
    for (const id of ["app.update", "app.rollback"]) expect(operations[id].maxTimeoutMs, id).toBe(4 * operations[id].timeoutMs);
  });
});

const serveJson = JSON.stringify({
  TCP: { 8093: { HTTPS: true } },
  Web: { "homebox.tail1234.ts.net:8093": { Handlers: { "/": { Proxy: "http://127.0.0.1:8093" } } } },
  AllowFunnel: {},
});

function fakeApps(installed = true, port = 8093) {
  return { inspect: vi.fn(async () => ({ applications: [{ id: "ntfy", installed, urls: installed && port ? [{ id: "web", host: port, exposure: "lan" }] : [] }] })) };
}

describe("the reachability op hands the task everything the planner decided", () => {
  it("keeps sourceAddress on outside-vantage probes", async () => {
    const facts = {
      installed: true, running: true, sidecars: [], serves: [],
      lanAddress: "192.168.1.10", tailnetAddress: null, tailnetDnsName: null,
      ports: [{ id: "web", label: "Web UI", host: 8095, exposure: "lan", protocol: "tcp" }],
    };
    let handed = null;
    await operations["app.reachability.inspect"].run({ id: "demo" }, {
      apps: { reachabilityFacts: async () => facts },
      runUnit: { runTask: async (name, parameters) => { handed = parameters; return { results: [] }; } },
      jobLog: null,
    });
    const outside = handed.probes.find((probe) => probe.sourceAddress);
    // The outside vantage is the whole feature; dropping this field once shipped it inert.
    expect(outside).toMatchObject({ url: "http://192.168.1.10:8095", sourceAddress: "192.168.1.10" });
  });
});

describe("app stats", () => {
  it("parses docker stats lines and rolls sidecars up into their app", () => {
    const output = [
      JSON.stringify({ Name: "bp-paperless-ngx", CPUPerc: "2.50%", MemUsage: "512MiB / 31.2GiB" }),
      JSON.stringify({ Name: "bp-paperless-ngx-broker", CPUPerc: "0.30%", MemUsage: "18.5MiB / 31.2GiB" }),
      JSON.stringify({ Name: "bp-ntfy", CPUPerc: "0.05%", MemUsage: "22MiB / 31.2GiB" }),
      JSON.stringify({ Name: "unrelated-container", CPUPerc: "9.99%", MemUsage: "1GiB / 31.2GiB" }),
      "garbage line",
    ].join("\n");
    const rows = parseDockerStats(output);
    expect(rows[0]).toEqual({ name: "bp-paperless-ngx", cpuPercent: 2.5, memBytes: 512 * 1024 ** 2 });
    const stats = aggregateAppStats(rows, ["paperless-ngx", "ntfy"]);
    expect(stats["paperless-ngx"]).toEqual({ cpuPercent: 2.8, memBytes: Math.round(512 * 1024 ** 2 + 18.5 * 1024 ** 2), containers: 2 });
    expect(stats.ntfy.containers).toBe(1);
    expect(Object.keys(stats)).toHaveLength(2);
  });
});

describe("app serve operations", () => {
  it("parses tailscale serve status", () => {
    expect(parseServeStatus(serveJson)).toEqual([{ dnsName: "homebox.tail1234.ts.net", port: 8093, target: "http://127.0.0.1:8093" }]);
    expect(parseServeStatus("garbage")).toEqual([]);
    expect(parseServeStatus("{}")).toEqual([]);
  });

  it("publishes an installed app's web port over tailnet HTTPS and reports the URL", async () => {
    const run = vi.fn(async (_binary, args) => {
      if (args[1] === "status") return { ok: true, stdout: serveJson, stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    });
    const result = await operations["app.serve.set"].run({ id: "ntfy", enabled: true }, { run, apps: fakeApps() });
    expect(result).toEqual({ id: "ntfy", enabled: true, port: 8093, url: "https://homebox.tail1234.ts.net:8093" });
    expect(run).toHaveBeenCalledWith(expect.stringContaining("tailscale"), ["serve", "--bg", "--yes", "--https=8093", "http://127.0.0.1:8093"], expect.anything());

    await operations["app.serve.set"].run({ id: "ntfy", enabled: false }, { run, apps: fakeApps() });
    expect(run).toHaveBeenCalledWith(expect.stringContaining("tailscale"), ["serve", "--yes", "--https=8093", "off"], expect.anything());
  });

  // An app given port 443 could take over, or take down, the tailnet address BoxPilot itself is
  // reached at: Serve would replace BoxPilot's entry with the app's, or withdraw it.
  it("leaves a tailnet port alone that publishes something other than the app", async () => {
    const boxpilotAt443 = JSON.stringify({ Web: { "homebox.tail1234.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } } } });
    const run = vi.fn(async (_binary, args) => (args[1] === "status" ? { ok: true, stdout: boxpilotAt443, stderr: "" } : { ok: true, stdout: "", stderr: "" }));
    const on443 = { inspect: vi.fn(async () => ({ applications: [{ id: "ntfy", name: "ntfy", installed: true, urls: [{ id: "web", host: 443, exposure: "tailnet" }], published: [{ id: "web", host: 443, protocol: "tcp", bind: "127.0.0.1", fixed: false, web: true }] }] })) };
    for (const enabled of [true, false]) {
      await expect(operations["app.serve.set"].run({ id: "ntfy", enabled }, { run, apps: on443 })).rejects.toThrow("Port 443 on the tailnet already publishes http://127.0.0.1:8787 at https://homebox.tail1234.ts.net, not this app; nothing was changed.");
    }
    await expect(operations["app.exposure.set"].run({ id: "ntfy", mode: "lan" }, { run, apps: on443 })).rejects.toThrow("Port 443 on the tailnet already publishes http://127.0.0.1:8787");
    expect(run.mock.calls.filter(([, args]) => args[1] !== "status")).toEqual([]);
    // Install and the move to Tailnet only publish after the app is in place: the port is skipped and said.
    const installed = await serveTailnetOnly({ name: "ntfy", exposure: "tailnet", hostPorts: [{ host: 443, protocol: "tcp", exposure: "loopback" }] }, { run });
    expect(installed.warnings?.[0]).toContain("443: that tailnet port already publishes http://127.0.0.1:8787 at https://homebox.tail1234.ts.net, so it was left alone");
    const tailnetOnly = { ...on443, reconfigure: vi.fn(async () => ({ hostPorts: [{ id: "web", host: 443, protocol: "tcp", exposure: "loopback" }] })) };
    await expect(operations["app.exposure.set"].run({ id: "ntfy", mode: "tailnet" }, { run, apps: tailnetOnly })).rejects.toThrow("443: that tailnet port already publishes http://127.0.0.1:8787");
    expect(run.mock.calls.filter(([, args]) => args[1] !== "status")).toEqual([]);
    expect(servesThisApp({ target: "http://127.0.0.1:443" }, 443)).toBe(true);
    expect(servesThisApp({ target: "localhost:8093" }, 8093)).toBe(true);
    expect(servesThisApp({ target: "http://127.0.0.1:8787" }, 443)).toBe(false);
    expect(servesThisApp({ target: "http://192.168.1.20:443" }, 443)).toBe(false);
    expect(servesThisApp({ target: null }, 443)).toBe(false);
  });

  // The Dockge port trap (2026-09-29): Dockge was on the home network (every address) and served at the same port, so
  // tailscaled held 100.x:5001 and Docker could not publish 0.0.0.0:5001 after a restart.
  it("refuses to serve an app published on every address, and serves one on loopback", async () => {
    const run = vi.fn(async (_binary, args) => (args[1] === "status" ? { ok: true, stdout: serveJson, stderr: "" } : { ok: true, stdout: "", stderr: "" }));
    const published = (bind) => ({ inspect: vi.fn(async () => ({ applications: [{ id: "ntfy", name: "ntfy", installed: true, urls: [{ id: "web", host: 8093, exposure: "lan" }], published: [{ id: "web", host: 8093, protocol: "tcp", bind, fixed: false, web: true }] }] })) });
    await expect(operations["app.serve.set"].run({ id: "ntfy", enabled: true }, { run, apps: published("0.0.0.0") })).rejects.toThrow("ntfy is on your home network at port 8093, published on every address, and Tailscale Serve would hold the same port on the tailnet address.");
    await expect(operations["app.serve.set"].run({ id: "ntfy", enabled: true }, { run, apps: published("*") })).rejects.toThrow("change who can reach it to Tailnet only");
    expect(run).not.toHaveBeenCalled();
    await expect(operations["app.serve.set"].run({ id: "ntfy", enabled: true }, { run, apps: published("127.0.0.1") })).resolves.toMatchObject({ enabled: true, url: "https://homebox.tail1234.ts.net:8093" });
  });

  it("stops serving and starts the app, for Repair's fix of a port Serve held", async () => {
    let served = true;
    const run = vi.fn(async (_binary, args) => {
      if (args[1] === "status") return { ok: true, stdout: served ? serveJson : "{}", stderr: "" };
      if (args.includes("off")) served = false;
      return { ok: true, stdout: "", stderr: "" };
    });
    const apps = { ...fakeApps(), action: vi.fn(async () => ({ id: "ntfy", action: "start", running: true, status: "running", recreated: true })) };
    const result = await operations["app.serve.set"].run({ id: "ntfy", enabled: false, start: true }, { run, apps });
    expect(result).toEqual({ id: "ntfy", enabled: false, port: 8093, url: null, withdrawn: "https://homebox.tail1234.ts.net:8093", started: true, status: "running", recreated: true });
    expect(apps.action).toHaveBeenCalledWith({ id: "ntfy", action: "start" }, expect.anything());
    // Without start it only withdraws, as before.
    served = true;
    apps.action.mockClear();
    await operations["app.serve.set"].run({ id: "ntfy", enabled: false }, { run, apps });
    expect(apps.action).not.toHaveBeenCalled();
  });

  it("withdraws a served app from the tailnet before putting it on the home network, and back if that fails", async () => {
    const order = [];
    let served = true;
    const run = vi.fn(async (_binary, args) => {
      if (args[1] === "status") return { ok: true, stdout: served ? serveJson : "{}", stderr: "" };
      order.push(`tailscale ${args.slice(1).join(" ")}`);
      served = !args.includes("off");
      return { ok: true, stdout: "", stderr: "" };
    });
    const apps = { ...fakeApps(), reconfigure: vi.fn(async () => { order.push("reconfigure"); return { hostPorts: [{ id: "web", host: 8093, protocol: "tcp", exposure: "lan", tailnet: "serve" }] }; }) };
    const result = await operations["app.exposure.set"].run({ id: "ntfy", mode: "lan" }, { run, apps });
    expect(order).toEqual(["tailscale --yes --https=8093 off", "reconfigure"]);
    expect(result).toMatchObject({ mode: "lan", served: false, urls: [], withdrawn: ["https://homebox.tail1234.ts.net:8093"] });

    order.length = 0; served = true;
    apps.reconfigure.mockImplementationOnce(async () => { order.push("reconfigure"); throw new Error("ntfy reconfiguration failed; the previous configuration was restored. Container exited"); });
    await expect(operations["app.exposure.set"].run({ id: "ntfy", mode: "lan" }, { run, apps })).rejects.toThrow("Tailscale Serve publishes it again at https://homebox.tail1234.ts.net:8093.");
    expect(order).toEqual(["tailscale --yes --https=8093 off", "reconfigure", "tailscale --bg --yes --https=8093 http://127.0.0.1:8093"]);
  });

  it("refuses to publish apps that are not installed or have no web port", async () => {
    const run = vi.fn();
    await expect(operations["app.serve.set"].run({ id: "ntfy", enabled: true }, { run, apps: fakeApps(false) })).rejects.toThrow("not installed");
    await expect(operations["app.serve.set"].run({ id: "ntfy", enabled: true }, { run, apps: fakeApps(true, null) })).rejects.toThrow("no web port");
    expect(run).not.toHaveBeenCalled();
  });

  it("reports serve state and degrades quietly when tailscale is absent", async () => {
    const up = vi.fn(async () => ({ ok: true, stdout: serveJson, stderr: "" }));
    await expect(operations["app.serve.inspect"].run({}, { run: up })).resolves.toEqual({ available: true, serves: [{ dnsName: "homebox.tail1234.ts.net", port: 8093, target: "http://127.0.0.1:8093" }] });
    const down = vi.fn(async () => ({ ok: false, stdout: "", stderr: "no tailscaled" }));
    await expect(operations["app.serve.inspect"].run({}, { run: down })).resolves.toEqual({ available: false, serves: [] });
  });
});

describe("who may measure the data folders", () => {
  const find = (id) => appOperations().find((operation) => operation.id === id);

  it("is not open to viewers", () => {
    // It reads through root's permissions, so it would hand a viewer the path and size of every
    // app's data - and each call is a folder walk holding a helper read slot for minutes.
    expect(find("app.data.usage").minimumRole).toBe("operator");
  });

  it("changes nothing, so it can never queue behind a deploy", () => {
    expect(find("app.data.usage").readOnly).toBe(true);
  });
});

describe("operations that re-render an app's compose file carry the devices the web process resolved", () => {
  // The helper runs with PrivateDevices, so a device glob resolved there matches nothing: Jellyfin
  // lost its GPU render node when its password or exposure changed, and Zigbee2MQTT refused to start.
  it("covers every app operation that ends in writing the project", async () => {
    const { deviceResolvingOperations } = await import("../catalog/devices.mjs");
    // app.reinstall writes the project again when its compose file is gone too (M35).
    // updateEach( is app.update for each app (the bulk operations share it).
    const rerendering = appOperations().filter((operation) => /apps\.(install|reinstall|update|reconfigure|rollbackApp|setPassword)\(|updateEach\(/.test(String(operation.run))).map((operation) => operation.id);
    expect(rerendering.length).toBeGreaterThan(4);
    // Several apps in one job are given each app's devices (devicesByApp, the index.mjs prepare hook).
    const perApp = rerendering.filter((id) => operations[id].parameters.fields.devicesByApp);
    expect(perApp.sort()).toEqual(["app.update.available", "app.update.many"]);
    expect([...deviceResolvingOperations].sort()).toEqual(rerendering.filter((id) => !perApp.includes(id)).sort());
    for (const id of deviceResolvingOperations) expect(operations[id].parameters.fields.devices, id).toBeTruthy();
  });

  it("hands them on when the password or the exposure changes", async () => {
    const apps = {
      setPassword: vi.fn(async () => ({ changed: true })),
      reconfigure: vi.fn(async () => ({ hostPorts: [] })),
      inspect: vi.fn(async () => ({ applications: [{ id: "jellyfin", installed: true, urls: [{ id: "web", host: 8096, exposure: "lan" }] }] })),
    };
    await operations["app.password.set"].run({ id: "jellyfin", password: "correct horse", devices: ["/dev/dri/renderD128"] }, { apps });
    expect(apps.setPassword).toHaveBeenCalledWith(expect.objectContaining({ id: "jellyfin", devices: ["/dev/dri/renderD128"] }), expect.anything());
    await operations["app.exposure.set"].run({ id: "jellyfin", mode: "lan", devices: ["/dev/dri/renderD128"] }, { apps, run: vi.fn() });
    expect(apps.reconfigure).toHaveBeenCalledWith(expect.objectContaining({ id: "jellyfin", devices: ["/dev/dri/renderD128"] }), expect.anything());
  });
});

describe("installing an app for the tailnet only (M38)", () => {
  const zulipServe = JSON.stringify({ TCP: { 8543: { HTTPS: true } }, Web: { "homebox.tail1234.ts.net:8543": { Handlers: { "/": { Proxy: "http://127.0.0.1:8543" } } } } });
  const installed = (exposure) => ({ install: vi.fn(async () => ({ installed: true, id: "zulip", name: "Zulip", exposure, hostPorts: [{ id: "web", host: 8543, protocol: "tcp", exposure: exposure === "tailnet" ? "loopback" : "lan", tailnet: "serve" }] })) });

  it("publishes its web port with Tailscale Serve once it is up, and says where", async () => {
    const run = vi.fn(async (_binary, args) => (args[1] === "status" ? { ok: true, stdout: zulipServe, stderr: "" } : { ok: true, stdout: "", stderr: "" }));
    const result = await operations["app.install"].run({ id: "zulip", values: {} }, { apps: installed("tailnet"), run });
    expect(run).toHaveBeenCalledWith(expect.stringContaining("tailscale"), ["serve", "--bg", "--yes", "--https=8543", "http://127.0.0.1:8543"], expect.anything());
    expect(result).toMatchObject({ installed: true, served: true, urls: ["https://homebox.tail1234.ts.net:8543"] });
    expect(result.warnings).toBeUndefined();
  });

  it("keeps the install and says how to publish it when Serve fails", async () => {
    const run = vi.fn(async (_binary, args) => (args[0] === "serve" && args[1] === "--bg" ? { ok: false, stdout: "", stderr: "serve: Tailscale is stopped" } : { ok: true, stdout: "{}", stderr: "" }));
    const result = await operations["app.install"].run({ id: "zulip", values: {} }, { apps: installed("tailnet"), run });
    expect(result).toMatchObject({ installed: true, served: false });
    expect(result.warnings[0]).toMatch(/publishing it with Tailscale Serve failed \(8543: serve: Tailscale is stopped\).*choose Publish on the tailnet/);
  });

  it("leaves an app on the home network alone", async () => {
    const run = vi.fn();
    const result = await operations["app.install"].run({ id: "zulip", values: { exposure: "lan" } }, { apps: installed("lan"), run });
    expect(run).not.toHaveBeenCalled();
    expect(result.served).toBeUndefined();
  });
});

// R4B3-6: a restore writes the backup's compose file again for this server and says who can reach the
// app and on which ports (exposure, hostPorts), as an install does; app.backup.restore ignored that,
// so restoring a tailnet-only backup left its web port on 127.0.0.1 with nothing publishing it.
describe("restoring a tailnet-only app's backup", () => {
  const serving = JSON.stringify({ Web: { "homebox.tail1234.ts.net:8384": { Handlers: { "/": { Proxy: "http://127.0.0.1:8384" } } } } });
  const restoring = (exposure, extra = {}) => ({ restoreAppBackup: vi.fn(async () => ({ restored: true, id: "relay", name: "Relay", backup: "20260819T120000Z.tar.gz", exposure, hostPorts: [{ id: "web", host: 8384, protocol: "tcp", exposure: exposure === "tailnet" ? "loopback" : "lan", tailnet: "serve" }], ...extra })) });
  const parameters = { id: "relay", backup: "20260819T120000Z.tar.gz" };

  it("publishes its web port with Tailscale Serve once it is back, and says where", async () => {
    const run = vi.fn(async (_binary, args) => (args[1] === "status" ? { ok: true, stdout: serving, stderr: "" } : { ok: true, stdout: "", stderr: "" }));
    const result = await operations["app.backup.restore"].run(parameters, { apps: restoring("tailnet"), run });
    expect(run).toHaveBeenCalledWith(expect.stringContaining("tailscale"), ["serve", "--bg", "--yes", "--https=8384", "http://127.0.0.1:8384"], expect.anything());
    expect(result).toMatchObject({ restored: true, served: true, urls: ["https://homebox.tail1234.ts.net:8384"] });
    expect(result.warnings).toBeUndefined();
  });

  it("keeps the restore, with its own warnings, and says how to publish it when Serve fails", async () => {
    const run = vi.fn(async (_binary, args) => (args[1] === "--bg" ? { ok: false, stdout: "", stderr: "serve: Tailscale is stopped" } : { ok: true, stdout: "{}", stderr: "" }));
    const result = await operations["app.backup.restore"].run(parameters, { apps: restoring("tailnet", { warnings: ["an earlier warning"] }), run });
    expect(result).toMatchObject({ restored: true, served: false });
    expect(result.warnings[0]).toBe("an earlier warning");
    expect(result.warnings[1]).toMatch(/^Relay is installed for your tailnet only, but publishing it with Tailscale Serve failed \(8384: serve: Tailscale is stopped\).*choose Publish on the tailnet\.$/);
  });

  it("leaves an app on the home network alone", async () => {
    const run = vi.fn();
    const result = await operations["app.backup.restore"].run(parameters, { apps: restoring("lan"), run });
    expect(run).not.toHaveBeenCalled();
    expect(result.served).toBeUndefined();
  });
});

describe("updating several apps in one job (M36)", () => {
  it("updates each in turn with its own devices, carries on past one that fails, and names it at the end", async () => {
    const calls = [];
    const apps = { update: vi.fn(async ({ id, devices }) => { calls.push([id, devices]); if (id === "immich") throw new Error("the new image did not become healthy; the previous one is back"); return { updated: true }; }) };
    const progress = vi.fn();
    const run = operations["app.update.many"].run({ ids: ["jellyfin", "immich", "plex"], devicesByApp: { plex: ["/dev/dri/renderD128"] } }, { apps, progress, timeScale: 1 });
    await expect(run).rejects.toThrow("immich: the new image did not become healthy; the previous one is back. jellyfin, plex were updated.");
    expect(calls).toEqual([["jellyfin", null], ["immich", null], ["plex", ["/dev/dri/renderD128"]]]);
    expect(apps.update.mock.calls.every(([, options]) => options.checkpoint === true)).toBe(true);
    await expect(operations["app.update.many"].run({ ids: ["jellyfin"] }, { apps: { update: async () => ({}) }, progress })).resolves.toEqual({ updated: true, apps: ["jellyfin"] });
    expect(operations["app.update.many"].risk).toBe("medium");
  });

  it("starts no app it could not finish in the time left, and names the ones it left alone", async () => {
    // Each update takes three hours on this clock; the job has twelve, and an update may take 120 minutes.
    let clock = 0;
    const apps = { update: vi.fn(async () => { clock += 3 * 60 * 60_000; return {}; }) };
    const ids = ["a1", "a2", "a3", "a4", "a5", "a6"];
    await expect(operations["app.update.many"].run({ ids }, { apps, progress: vi.fn(), timeScale: 1, now: () => clock })).rejects.toThrow("not started in the time left: a5, a6. a1, a2, a3, a4 were updated.");
    expect(apps.update.mock.calls.map(([{ id }]) => id)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(operations["app.update.many"].timeoutMs).toBe(12 * 60 * 60_000);
  });

  it("updates, unattended, every app with an update ready, each backed up first, and leaves the rest alone", async () => {
    const calls = [];
    const apps = {
      inspect: vi.fn(async () => ({ applications: [
        { id: "theyspy", installed: true, updateAvailable: true },
        { id: "jellyfin", installed: true, updateAvailable: true },
        { id: "plex", installed: true, updateAvailable: false },
        { id: "immich", installed: false, updateAvailable: false },
        { id: "ollama", installed: true, updateAvailable: true },
      ] })),
      update: vi.fn(async ({ id, devices }, options) => { calls.push([id, devices, options.checkpoint]); return { updated: true }; }),
    };
    const progress = vi.fn();
    const result = await operations["app.update.available"].run({ exclude: ["ollama"], devicesByApp: { jellyfin: ["/dev/dri/renderD128"], plex: ["/dev/dri/renderD128"] } }, { apps, progress, timeScale: 1 });
    expect(result).toEqual({ updated: true, apps: ["theyspy", "jellyfin"] });
    // A backup (checkpoint) before each update, always; devices only for the apps that glob for them.
    expect(calls).toEqual([["theyspy", null, true], ["jellyfin", ["/dev/dri/renderD128"], true]]);
    expect(operations["app.update.available"].risk).toBe("medium");
    expect(operations["app.update.available"].timeoutMs).toBe(12 * 60 * 60_000);

    const quiet = { inspect: async () => ({ applications: [{ id: "plex", installed: true, updateAvailable: false }] }), update: vi.fn() };
    await expect(operations["app.update.available"].run({}, { apps: quiet, progress })).resolves.toEqual({ updated: false, apps: [] });
    expect(quiet.update).not.toHaveBeenCalled();
    const spec = operations["app.update.available"].parameters;
    expect(validateParameters(spec, {}, "t")).toBeNull();
    expect(validateParameters(spec, { exclude: ["../etc"] }, "t")).toContain("up to 50");
  });

  it("names the apps past the twentieth as left for the next run, rather than dropping them", async () => {
    // The 21st and later were cut off silently and the job still said every app was updated.
    const ids = Array.from({ length: 23 }, (_, index) => `a${index + 1}`);
    const apps = { inspect: async () => ({ applications: ids.map((id) => ({ id, installed: true, updateAvailable: true })) }), update: vi.fn(async () => ({ updated: true })) };
    const progress = vi.fn();
    const result = await operations["app.update.available"].run({}, { apps, progress, timeScale: 1, now: () => 0 });
    expect(apps.update).toHaveBeenCalledTimes(20);
    expect(result).toEqual({ updated: true, apps: ids.slice(0, 20), left: ["a21", "a22", "a23"] });
    expect(progress).toHaveBeenCalledWith("Left for the next run, which takes twenty apps at a time: a21, a22, a23", "stdout");
  });

  it("takes 1 to 20 different apps, and devices only as /dev paths per named app", () => {
    const spec = operations["app.update.many"].parameters;
    expect(validateParameters(spec, { ids: ["jellyfin", "plex"] }, "t")).toBeNull();
    expect(validateParameters(spec, { ids: [] }, "t")).toContain("1 to 20");
    expect(validateParameters(spec, { ids: ["jellyfin", "jellyfin"] }, "t")).toContain("1 to 20");
    expect(validateParameters(spec, { ids: ["../etc"] }, "t")).toContain("1 to 20");
    expect(validateParameters(spec, { ids: ["plex"], devicesByApp: { plex: ["/dev/dri/renderD128"] } }, "t")).toBeNull();
    expect(validateParameters(spec, { ids: ["plex"], devicesByApp: { plex: ["/etc/shadow"] } }, "t")).toContain("/dev paths");
  });
});

/**
 * Two app reads that were in the registry and named by no test (M56.2). `app.stats.inspect` is the
 * one with logic of its own: it groups docker stats rows by app, and the comment above it records
 * that the full inspection used to run here too, on every Apps page load, beside the one /catalog
 * had already paid for.
 */
describe("app reads nothing had tested", () => {
  const operation = (id) => appOperations().find((entry) => entry.id === id);

  it("checks for updates through the catalog comparison, as a plain read", async () => {
    const found = operation("app.updates.inspect");
    expect(found).toMatchObject({ risk: "low", readOnly: true, minimumRole: null });
    const apps = { checkUpdates: vi.fn(async () => ({ updates: [{ id: "immich" }] })) };
    await expect(found.run({}, { apps })).resolves.toEqual({ updates: [{ id: "immich" }] });
  });

  it("reads live stats and asks only for the ids, not a full inspection", async () => {
    const found = operation("app.stats.inspect");
    expect(found).toMatchObject({ risk: "low", readOnly: true });
    const rows = [
      { Name: "bp-immich", CPUPerc: "12.00%", MemUsage: "100MiB / 1GiB" },
      { Name: "bp-immich-db", CPUPerc: "3.00%", MemUsage: "50MiB / 1GiB" },
      { Name: "something-else", CPUPerc: "1.00%", MemUsage: "10MiB / 1GiB" },
    ].map((row) => JSON.stringify(row)).join("\n");
    const apps = { installedIds: vi.fn(async () => ["immich"]), inspect: vi.fn() };
    const run = vi.fn(async () => ({ ok: true, stdout: rows }));
    const read = await found.run({}, { run, apps });
    expect(read.available).toBe(true);
    expect(Object.keys(read.stats)).toEqual(["immich"]);
    // The cheap read, not the expensive one.
    expect(apps.installedIds).toHaveBeenCalled();
    expect(apps.inspect).not.toHaveBeenCalled();
    // The binary comes from BOXPILOT_DOCKER_BINARY, so the path is the host's business; the
    // arguments are this operation's.
    expect(run).toHaveBeenCalledWith(expect.any(String), ["stats", "--no-stream", "--format", "json"], expect.anything());
  });

  it("falls back to the full inspection only when there is no ids read", async () => {
    const apps = { inspect: vi.fn(async () => ({ applications: [{ id: "immich" }] })) };
    const read = await operation("app.stats.inspect").run({}, { run: async () => ({ ok: true, stdout: "" }), apps });
    expect(apps.inspect).toHaveBeenCalled();
    expect(read.available).toBe(true);
  });

  it("says the stats are unavailable rather than reporting none when docker will not answer", async () => {
    const apps = { installedIds: async () => ["immich"] };
    const read = await operation("app.stats.inspect").run({}, { run: async () => ({ ok: false, stdout: "" }), apps });
    expect(read).toEqual({ available: false, stats: {} });
  });
});

describe("the list of newer app versions (ADR-023)", () => {
  it("is read by a root task that is told nothing: the web service cannot name an image through it", async () => {
    const read = operations["catalog.pins.read"];
    expect(read).toMatchObject({ risk: "low", internal: true });
    expect(validateParameters(read.parameters, { url: "https://elsewhere.example" })).toContain("accepts no parameters");
    const runTask = vi.fn(async () => ({ changed: true }));
    await read.run({}, { runUnit: { runTask } });
    expect(runTask).toHaveBeenCalledWith("catalog.pins.read", {}, expect.any(Object));
  });

  it("hands the image a person approved to the update", async () => {
    const image = `ghcr.io/example/wiki:1.0.1@sha256:${"a".repeat(64)}`;
    const update = vi.fn(async () => ({}));
    await operations["app.update"].run({ id: "wiki", image }, { apps: { update } });
    expect(update).toHaveBeenCalledWith({ id: "wiki", devices: null, image }, expect.any(Object));
    expect(validateParameters(operations["app.update"].parameters, { id: "wiki", image })).toBeNull();
    expect(validateParameters(operations["app.update"].parameters, { id: "wiki", image: "wiki:1 --privileged" })).toContain("image");
  });
});
