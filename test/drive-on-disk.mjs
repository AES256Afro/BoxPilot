import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * A temporary folder standing in for a mounted drive, for the drive file tests (ADR-027). The folder
 * and everything done in it is real; what the host says about its mounts and containers is made up.
 */
export async function driveOnDisk(tree = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "boxpilot-drive-")));
  const mountpoint = path.join(root, "mnt", "media");
  await mkdir(mountpoint, { recursive: true });
  const put = async (relative, content = "x") => {
    const file = path.join(mountpoint, relative);
    await mkdir(relative.endsWith("/") ? file : path.dirname(file), { recursive: true });
    if (!relative.endsWith("/")) await writeFile(file, content);
    return file;
  };
  for (const [relative, content] of Object.entries(tree)) await put(relative, content);
  const host = {
    mounts: ["/ ext4 8:2 / rw,relatime /dev/sda2", `${mountpoint} ext4 8:17 / rw,relatime /dev/sdb1`],
    containers: /** @type {Array<{ name: string, sources: string[] }>} */ ([]),
    docker: /** @type {any} */ (null), stat: { ok: true, stdout: "1", stderr: "" },
    calls: /** @type {string[][]} */ ([]),
  };
  const ok = (stdout) => ({ ok: true, code: 0, stdout, stderr: "" });
  const run = async (binary, args) => {
    host.calls.push([binary, ...args]);
    if (binary.endsWith("findmnt")) return ok(host.mounts.join("\n"));
    if (binary.endsWith("stat")) return host.stat;
    if (binary.endsWith("docker") && host.docker) return host.docker;
    if (binary.endsWith("docker")) return ok(args[0] === "ps" ? host.containers.map((_entry, index) => `c${index}`).join("\n") : JSON.stringify(host.containers.map((entry, index) => ({ Id: `c${index}`, Name: `/${entry.name}`, Mounts: entry.sources.map((Source) => ({ Source })) }))));
    return { ok: false, code: 1, stdout: "", stderr: "unexpected" };
  };
  const etc = { "/etc/fstab": `UUID=1 / ext4 defaults 0 1\n# boxpilot:media\nUUID=2 ${mountpoint} ext4 nofail 0 0\n` };
  const files = {
    readFile: async (file) => { if (file in etc) return etc[file]; throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    readdir: async (folder) => { const inside = Object.keys(etc).filter((file) => path.posix.dirname(file) === folder).map((file) => path.posix.basename(file)); if (inside.length) return inside; throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
    realpath,
  };
  // The temporary folder is not a mount of its own, so the check against the mount table is replaced here.
  const dependencies = { run, files, isEntry: () => true, prove: async () => {} };
  return { root, mountpoint, put, host, etc, files, run, dependencies, at: (relative) => path.join(mountpoint, relative), remove: () => rm(root, { recursive: true, force: true }) };
}
