/**
 * The installer's preflight (M61): run for real by sh, with the machine it reads (/etc/os-release,
 * /proc/meminfo, df, ss, uname, getent, systemctl) replaced by a scratch directory and stubs. The
 * rest of the installer is run with stubs by tests/ubuntu/install-upgrade-stubbed.sh.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onWindows } from "../test/platform.mjs";

const source = (await readFile("scripts/boxpilot-install.sh", "utf8")).replaceAll("\r\n", "\n");
const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

const stubs = {
  uname: 'echo "${STUB_ARCH:-x86_64}"',
  df: `for a; do p="$a"; done
echo "Filesystem 1024-blocks Used Available Capacity Mounted on"
case "$p" in */opt) echo "$STUB_DF_OPT" ;; */var/lib) echo "$STUB_DF_VAR" ;; esac`,
  ss: 'printf "%s" "${STUB_SS:-}"',
  systemctl: 'case "$1" in show) echo "${STUB_MAINPID:-0}" ;; esac',
  getent: '[ "${STUB_RESOLVE:-yes}" = yes ]',
};
const disk = (device, freeKb) => `${device} 100000000 1000000 ${freeKb} 10% /`;
const GiB = 1048576;

/** A machine: its release, memory and disks as files and stubs. Returns a function that runs the installer on it. */
async function machine({ osRelease = 'NAME="Ubuntu"\nID=ubuntu\nVERSION_ID="24.04"\n', debian = true, memKb = 4 * GiB, swapKb = 0, envFile = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "boxpilot-preflight-"));
  directories.push(root);
  const fake = path.join(root, "fake");
  await mkdir(path.join(fake, "etc", "boxpilot"), { recursive: true });
  await mkdir(path.join(fake, "proc"), { recursive: true });
  await mkdir(path.join(fake, "opt"), { recursive: true });
  await mkdir(path.join(fake, "var", "lib"), { recursive: true });
  if (osRelease !== null) await writeFile(path.join(fake, "etc", "os-release"), osRelease);
  if (debian) await writeFile(path.join(fake, "etc", "debian_version"), "trixie/sid\n");
  if (envFile) await writeFile(path.join(fake, "etc", "boxpilot", "boxpilot.env"), "BOXPILOT_PORT=8787\n");
  await writeFile(path.join(fake, "proc", "meminfo"), `MemTotal:       ${memKb} kB\nMemFree:        1000 kB\nSwapTotal:      ${swapKb} kB\n`);
  const bin = path.join(root, "bin");
  await mkdir(bin);
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(path.join(bin, name), 0o755);
  }
  const script = source.replaceAll("/etc/", `${fake}/etc/`).replaceAll("/proc/", `${fake}/proc/`)
    .replace("for PF_DIR in /opt /var/lib", `for PF_DIR in ${fake}/opt ${fake}/var/lib`);
  expect(script).toContain(`${fake}/opt`);
  const installer = path.join(root, "install.sh");
  await writeFile(installer, script);
  return (args, env = {}) => {
    const result = spawnSync("sh", [installer, ...args], {
      encoding: "utf8",
      env: { PATH: `${bin}:${process.env.PATH}`, STUB_DF_OPT: disk("/dev/sda2", 40 * GiB), STUB_DF_VAR: disk("/dev/sda2", 40 * GiB), ...env },
    });
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  };
}
const lines = (out) => out.split("\n").filter((line) => /^ {2}(ok|warn|stop) /.test(line)).map((line) => line.trim().replace(/\s+/, " "));

// Needs a POSIX sh and executable stubs; Linux CI runs it under dash, as Ubuntu does.
describe.skipIf(onWindows)("the installer's preflight", () => {
  it("says a ready machine is ready, without sudo and without changing anything", async () => {
    const run = await machine();
    const { status, out } = run(["--check"]);
    expect(status).toBe(0);
    expect(lines(out)).toEqual(["ok Ubuntu 24.04 LTS", "ok x86_64 processor", "ok 4.0 GiB of memory", expect.stringMatching(/^ok 40\.0 GiB free for .*\/opt$/), "ok port 8787 is free", "ok github.com and nodejs.org resolve"]);
    expect(out).toContain("ready for BoxPilot");
    // Run as this account: the check needs no root, and it stops before anything else happens.
    expect(out).not.toContain("run with sudo");
    expect(out).not.toContain("installing curl");
  });

  it("says every stop at once and installs nothing", async () => {
    const run = await machine({ osRelease: null, debian: false, memKb: 512 * 1024 });
    const env = { STUB_ARCH: "riscv64", STUB_DF_OPT: disk("/dev/sda2", GiB), STUB_DF_VAR: disk("/dev/sdb1", 30 * GiB), STUB_SS: 'LISTEN 0 511 0.0.0.0:9100 0.0.0.0:* users:(("nginx",pid=812,fd=6))\n' };
    const check = run(["--check", "--port", "9100"], env);
    expect(check.status).toBe(1);
    expect(lines(check.out).filter((line) => line.startsWith("stop"))).toEqual([
      "stop this is not Ubuntu or Debian: the installer uses apt and Ubuntu's layout",
      "stop riscv64 processor: Node.js 24 is installed for x86_64 and arm64 only",
      "stop 0.5 GiB of memory and 0.0 GiB of swap: building BoxPilot needs 1 GiB between them (add swap)",
      expect.stringMatching(/^stop 1\.0 GiB free for .*\/opt: the install needs 2 GiB/),
      "stop port 9100 is taken by nginx (pid 812): pass --port with a free one, 1024 to 65535",
    ]);
    // /var/lib is another filesystem here, with room: said on its own line.
    expect(lines(check.out)).toContainEqual(expect.stringMatching(/^ok 30\.0 GiB free for .*\/var\/lib$/));
    expect(check.out).toContain("not ready: 5 to fix above");

    const install = run(["--port", "9100"], env);
    expect(install.status).toBe(1);
    expect(install.out).toContain("ERROR: not ready: 5 to fix above, or pass --ignore-preflight to install anyway");
    expect(install.out).not.toContain("run with sudo");
  });

  it("goes on past its stops when told to, but never past what nothing works without", async () => {
    const run = await machine({ memKb: 700 * 1024 });
    const { status, out } = run(["--ignore-preflight"]);
    expect(lines(out)).toContainEqual(expect.stringMatching(/^stop 0\.7 GiB of memory/));
    expect(out).toContain("installing anyway (--ignore-preflight)");
    // The next thing it does is ask for root: this account is not.
    expect(status).toBe(1);
    expect(out).toContain("ERROR: run with sudo");
    // Swap counts toward what the build has.
    expect(lines((await machine({ memKb: 700 * 1024, swapKb: 2 * GiB }))(["--check"]).out)).toContainEqual("warn 0.7 GiB of memory: enough to install, tight once apps run (2 GiB or more is better)");
  });

  it("warns, and still says ready, for an untested release, a small machine and little room", async () => {
    const run = await machine({ osRelease: 'ID=debian\nVERSION_ID="12"\n', memKb: 1.5 * GiB });
    const { status, out } = run(["--check"], { STUB_DF_OPT: disk("/dev/sda2", 5 * GiB), STUB_DF_VAR: disk("/dev/sda2", 5 * GiB), STUB_RESOLVE: "no" });
    expect(status).toBe(0);
    expect(lines(out).filter((line) => line.startsWith("warn"))).toEqual([
      "warn debian 12: BoxPilot is tested on Ubuntu 22.04, 24.04 and 26.04 LTS only",
      "warn 1.5 GiB of memory: enough to install, tight once apps run (2 GiB or more is better)",
      expect.stringMatching(/^warn 5\.0 GiB free for .*\/opt: enough to install; apps and their backups need more$/),
      "warn could not look up github.com nodejs.org: the install downloads from them (fine if a proxy looks them up)",
    ]);
    expect(lines((await machine({ osRelease: 'ID=ubuntu\nVERSION_ID="25.10"\n' }))(["--check"]).out)[0]).toBe("warn Ubuntu 25.10: BoxPilot is tested on 22.04, 24.04 and 26.04 LTS");
  });

  it("does not count BoxPilot's own port against it", async () => {
    const own = 'LISTEN 0 511 127.0.0.1:8787 0.0.0.0:* users:(("node",pid=4242,fd=21))\n';
    // A re-run keeps the port BoxPilot holds: not checked.
    expect(lines((await machine({ envFile: true }))(["--check"], { STUB_SS: own }).out).some((line) => line.includes("port"))).toBe(false);
    // Asked for by number: BoxPilot's service holds it.
    const run = await machine({ envFile: true });
    expect(lines(run(["--check", "--port", "8787"], { STUB_SS: own, STUB_MAINPID: "4242" }).out)).toContainEqual("ok port 8787 is BoxPilot's own");
    // Without sudo ss names no process: in use, by whom unknown, so a warning rather than a stop.
    const unseen = run(["--check", "--port", "8787"], { STUB_SS: "LISTEN 0 511 127.0.0.1:8787 0.0.0.0:*\n" });
    expect(unseen.status).toBe(0);
    expect(lines(unseen.out)).toContainEqual("warn port 8787 is in use by something this account cannot see (run the check with sudo to see what)");
    // A port in another program's hands on a re-run asked to move there.
    expect(run(["--check", "--port", "8787"], { STUB_SS: own, STUB_MAINPID: "999" }).status).toBe(1);
  });
});
