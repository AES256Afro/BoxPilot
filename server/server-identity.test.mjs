import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAnotherServers, madeBy, otherServersSeen, otherServersWords, ownCloudFolder, ownCloudFolderPattern, recordedServer, serverForRecord, serverIdentity, serverIdPattern, serverWords } from "./server-identity.mjs";

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });
async function identityFile() { const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-identity-")); directories.push(directory); return path.join(directory, "server-identity.json"); }

const homebox = { id: "a".repeat(32), name: "homebox" };
const attic = { id: "b".repeat(32), name: "attic" };

describe("this server's id (U6)", () => {
  it("is made once, at random, and kept when the server is renamed", async () => {
    const file = await identityFile();
    const first = await serverIdentity({ file, hostname: () => "homebox", now: () => new Date("2026-12-23T10:00:00Z") });
    expect(first).toEqual({ id: expect.stringMatching(serverIdPattern), name: "homebox" });
    expect(await serverIdentity({ file, hostname: () => "attic" })).toEqual({ id: first.id, name: "attic" });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ schemaVersion: 1, id: first.id, createdAt: "2026-12-23T10:00:00.000Z" });
    expect((await serverIdentity({ file: await identityFile(), hostname: () => "homebox" })).id).not.toBe(first.id);
  });

  it("is one id when the helper and a task are both first", async () => {
    const file = await identityFile();
    const all = await Promise.all(Array.from({ length: 8 }, () => serverIdentity({ file, hostname: () => "homebox" })));
    expect(new Set(all.map((server) => server.id)).size).toBe(1);
    expect(await readdir(path.dirname(file))).toEqual(["server-identity.json"]);
  });

  it("never replaces a damaged file with a new id; the backup goes ahead without one and says so", async () => {
    const file = await identityFile();
    await writeFile(file, "{}");
    await expect(serverIdentity({ file })).rejects.toThrow("does not hold this server's id");
    expect(await readFile(file, "utf8")).toBe("{}");
    const progress = vi.fn();
    expect(await serverForRecord(() => serverIdentity({ file }), progress)).toBeNull();
    expect(progress).toHaveBeenCalledWith(expect.stringContaining("will not say which server made it"), "stderr");
  });
});

describe("which server a record names (U6)", () => {
  it("reads one with an id, and takes anything else as recording none", () => {
    expect(recordedServer({ server: homebox })).toEqual(homebox);
    expect(recordedServer({ server: { id: homebox.id, name: "a\n\u001b[31mb<script>" } })).toEqual({ id: homebox.id, name: "a31mbscript" });
    for (const record of [null, undefined, {}, { server: "homebox" }, { server: { id: "../x", name: "x" } }, { server: { name: "homebox" } }]) expect(recordedServer(record)).toBeNull();
    expect(serverWords(homebox)).toBe("homebox (aaaaaaaa)");
    expect(serverWords({ id: homebox.id, name: null })).toBe("the server aaaaaaaa");
  });

  it("treats a record without an id as this server's when pruning, and a named one as another's when it is not", () => {
    expect(isAnotherServers({}, homebox)).toBe(false);
    expect(isAnotherServers({ server: homebox }, homebox)).toBe(false);
    expect(isAnotherServers({ server: attic }, homebox)).toBe(true);
    // This server's id unreadable: nothing that names a server is taken for its own.
    expect(isAnotherServers({ server: homebox }, null)).toBe(true);
  });

  it("counts this server's backup as the owner's only once it carried on the owner's data", () => {
    const carriedOn = { server: attic, snapshotRestore: { snapshot: "s", dataFrom: "20261201T020000Z.tar.gz", server: homebox } };
    expect(madeBy({ server: homebox }, homebox, attic)).toBe("owner");
    expect(madeBy({ server: attic }, homebox, attic)).toBe("other");
    expect(madeBy(carriedOn, homebox, attic)).toBe("owner");
    expect(madeBy({ ...carriedOn, snapshotRestore: { ...carriedOn.snapshotRestore, dataFrom: null } }, homebox, attic)).toBe("other");
    // The same from a third server's point of view: the owner may still run beside the one that carried on.
    expect(madeBy(carriedOn, homebox, { id: "c".repeat(32), name: "shed" })).toBe("other");
    expect(madeBy({}, homebox, attic)).toBe("unrecorded");
    expect(madeBy({ server: attic }, null, attic)).toBe("owner");
    expect(madeBy({ server: homebox }, null, attic)).toBe("other");
  });

  it("gathers what was passed over by server, and gives each server a cloud folder of its own", () => {
    const seen = otherServersSeen();
    seen.add({ server: attic }, "20261202T020000Z.tar.gz");
    seen.add({ server: attic }, "20261201T020000Z.tar.gz");
    seen.add({}, "20261203T020000Z.tar.gz");
    expect(seen.list()).toEqual([{ ...attic, count: 2, newest: "20261202T020000Z.tar.gz" }]);
    expect(otherServersWords(seen.list())).toBe("2 backups made by attic (bbbbbbbb), the newest 20261202T020000Z.tar.gz");
    expect(ownCloudFolder(homebox)).toBe("boxpilot/homebox-aaaaaaaa");
    expect(ownCloudFolder({ id: attic.id, name: "Küche Server!" })).toBe("boxpilot/k-che-server-bbbbbbbb");
    expect(ownCloudFolder({ id: attic.id, name: "日本" })).toBe("boxpilot/server-bbbbbbbb");
    for (const server of [homebox, { id: attic.id, name: "x".repeat(64) }]) expect(ownCloudFolder(server).replace("boxpilot/", "")).toMatch(ownCloudFolderPattern);
  });
});
