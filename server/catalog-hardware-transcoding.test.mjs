import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import YAML from "yaml";
import { createAppHelper } from "./app-helper.mjs";
import { createDeviceResolver } from "./catalog/devices.mjs";
import { createCatalogService, defaultCatalogDirectory, loadCatalog } from "./catalog/index.mjs";

/**
 * The media apps that hand a GPU render node to the container that transcodes, taken through the
 * path a real install takes: the web process finds the device (the helper's own /dev is private),
 * the job carries it, the deployer writes compose.yaml.
 *
 * Emby and PhotoPrism are left out on purpose. Emby drops to UID 1000 and only joins the groups in
 * GIDLIST, and nothing here can tell it this server's render group; PhotoPrism's Quick Sync needs
 * PHOTOPRISM_INIT, which installs drivers from the network at every start.
 */
const transcoders = ["jellyfin", "plex", "immich", "frigate", "tdarr"];

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

async function fakeDocker(_binary, args) {
  if (args[0] === "version") return { ok: true, stdout: "28.0.0", stderr: "" };
  if (args[0] === "inspect") {
    const wantsName = String(args[2] ?? "").includes('"name"');
    return { ok: true, stdout: args.slice(3).map((name) => JSON.stringify({ ...(wantsName ? { name: `/${name}` } : {}), running: true, status: "running", health: "healthy", restarts: 0, image: "sha256:x", startedAt: "x", exitCode: 0 })).join("\n"), stderr: "" };
  }
  if (args[0] === "run") return { ok: true, stdout: "1000", stderr: "" };
  if (args[0] === "compose") return { ok: true, stdout: args.includes("ls") ? "[]" : "", stderr: "" };
  return { ok: true, stdout: "", stderr: "" };
}

/** Install one catalog app on a server whose /dev/dri holds `dri`, and return the compose file written. */
async function composeFor(id, dri) {
  const catalog = createCatalogService({ directory: defaultCatalogDirectory, ttlMs: 60_000 });
  const catalogRoot = await mkdtemp(path.join(os.tmpdir(), "bp-hw-")); directories.push(catalogRoot);
  const backupRoot = await mkdtemp(path.join(os.tmpdir(), "bp-hwbk-")); directories.push(backupRoot);
  let nowMs = Date.parse("2026-08-19T12:00:00.000Z");
  const apps = createAppHelper({
    catalogRoot, backupRoot, catalog,
    runDocker: fakeDocker,
    clock: () => new Date(nowMs),
    wait: async (ms) => { nowMs += ms ?? 1000; },
    chownDirectory: async () => {},
    // The helper's /dev is empty on a real server: only what the web process found may count.
    listDevices: async () => [],
    runCommand: async () => ({ ok: true, stdout: "", stderr: "" }),
    lanAddress: "192.168.1.10",
  });
  const withDevices = createDeviceResolver({ catalog, listDirectory: async (directory) => (directory === "/dev/dri" ? dri : ["null", "zero", "sda"]) });
  await apps.install(await withDevices({ id, values: {} }));
  return YAML.parse(await readFile(path.join(catalogRoot, id, "compose.yaml"), "utf8"));
}

describe("hardware transcoding in the media apps", () => {
  it("every one of them asks for the render node, and only as an optional device", async () => {
    const { manifests } = await loadCatalog();
    for (const id of transcoders) {
      const manifest = manifests.find((entry) => entry.id === id);
      expect(manifest, id).toBeTruthy();
      expect(manifest.optionalDevices, id).toEqual(["/dev/dri/renderD*"]);
      expect(manifest.devices, id).toEqual([]);
      // A container that drops to another user cannot open the node (root:render 0660) unless its
      // image adds the group itself. Plex's does at start; the others here run as root.
      expect(manifest.user, id).toBeNull();
      expect(manifest.notes, id).toContain("/dev/dri/renderD128");
    }
  });

  it.each(transcoders)("%s gets the render node when the server has one, and the same compose file without it otherwise", async (id) => {
    const without = await composeFor(id, ["card0"]);
    const withNode = await composeFor(id, ["card0", "renderD128"]);

    expect(without.services[id].devices, "no device line on a server without a render node").toBeUndefined();
    expect(withNode.services[id].devices).toEqual(["/dev/dri/renderD128:/dev/dri/renderD128"]);
    // Only the app's own container gets it: never a database or a cache beside it.
    for (const [service, definition] of Object.entries(withNode.services)) if (service !== id) expect(definition.devices, `${id}: ${service}`).toBeUndefined();

    delete withNode.services[id].devices;
    expect(withNode).toEqual(without);
  });

  it("passes every render node of a server with two GPUs", async () => {
    const compose = await composeFor("jellyfin", ["card0", "card1", "renderD128", "renderD129"]);
    expect(compose.services.jellyfin.devices).toEqual(["/dev/dri/renderD128:/dev/dri/renderD128", "/dev/dri/renderD129:/dev/dri/renderD129"]);
  });
});
