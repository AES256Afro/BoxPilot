import { mkdir, mkdtemp, rm, stat, symlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onWindows } from "../test/platform.mjs";
import { closeHelperSocket } from "./helper-socket.mjs";

/*
 * The root helper's socket is the web service's alone (M62): owned by the account that owns the web
 * service's state folder, mode 0600, so a process that only shares the boxpilot group gets nowhere.
 */

const folders = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});

const fakeFs = (folder) => {
  const calls = [];
  return {
    calls,
    fs: {
      lstat: vi.fn(async () => {
        if (!folder) throw Object.assign(new Error("gone"), { code: "ENOENT" });
        return { isDirectory: () => folder.directory ?? true, uid: folder.uid, gid: folder.gid };
      }),
      chown: vi.fn(async (...args) => { calls.push(["chown", ...args]); }),
      chmod: vi.fn(async (...args) => { calls.push(["chmod", ...args]); }),
    },
  };
};

describe("the helper socket's owner", () => {
  it("gives the socket to the web service's account at 0600, owner first", async () => {
    const { fs, calls } = fakeFs({ uid: 998, gid: 997 });
    await expect(closeHelperSocket("/run/boxpilot/helper.sock", { stateDirectory: "/var/lib/boxpilot", fs })).resolves.toEqual({ mode: 0o600, uid: 998 });
    expect(calls).toEqual([["chown", "/run/boxpilot/helper.sock", 998, 997], ["chmod", "/run/boxpilot/helper.sock", 0o600]]);
  });

  it("keeps the group's 0660 when the state folder is root's, missing, or not a folder", async () => {
    for (const folder of [{ uid: 0, gid: 0 }, null, { uid: 998, gid: 997, directory: false }]) {
      const { fs, calls } = fakeFs(folder);
      await expect(closeHelperSocket("/run/boxpilot/helper.sock", { stateDirectory: "/var/lib/boxpilot", fs })).resolves.toEqual({ mode: 0o660, uid: null });
      expect(calls).toEqual([["chmod", "/run/boxpilot/helper.sock", 0o660]]);
    }
  });

  // A real listening socket and real modes: needs a POSIX filesystem.
  it.skipIf(onWindows)("closes a real listening socket to everyone but the folder's owner, and is not fooled by a link", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bp-sock-"));
    folders.push(root);
    const state = path.join(root, "state");
    await mkdir(state);
    const socketPath = path.join(root, "helper.sock");
    const server = net.createServer();
    await new Promise((resolve) => server.listen(socketPath, () => resolve(undefined)));
    try {
      const uid = process.getuid?.() ?? 0;
      const answer = await closeHelperSocket(socketPath, { stateDirectory: state });
      if (uid === 0) {
        // Root owns the temporary folder, so this is the development fallback.
        expect(answer).toEqual({ mode: 0o660, uid: null });
      } else {
        expect(answer).toEqual({ mode: 0o600, uid });
        const after = await stat(socketPath);
        expect(after.mode & 0o777).toBe(0o600);
        expect(after.uid).toBe(uid);
      }
      // A link in place of the state folder names no owner.
      const link = path.join(root, "linked");
      await symlink(state, link);
      await expect(closeHelperSocket(socketPath, { stateDirectory: link })).resolves.toEqual({ mode: 0o660, uid: null });
      expect((await stat(socketPath)).mode & 0o777).toBe(0o660);
    } finally {
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    }
  });
});
