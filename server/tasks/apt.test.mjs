import { describe, expect, it, vi } from "vitest";
import { aptAutoremove, aptInstall, aptRemove, aptRepair, aptTaskInternals, aptUnattendedSet, aptUpdate, aptUpgrade, validPackageList } from "./apt.mjs";

// The dpkg answers that keep an operator's edited configuration file and never wait on a terminal.
const confold = ["-o", "Dpkg::Options::=--force-confdef", "-o", "Dpkg::Options::=--force-confold"];

function fakeRun(versions = {}, { failApt = false } = {}) {
  return vi.fn(async (binary, args) => {
    if (binary === "/usr/bin/dpkg-query") {
      const name = args[args.length - 1];
      return versions[name] ? { ok: true, stdout: `install ok installed\t${versions[name]}`, stderr: "" } : { ok: false, stdout: "", stderr: "not installed" };
    }
    if (binary === "/usr/bin/dpkg") return { ok: true, stdout: "", stderr: "" };
    if (binary === "/usr/bin/apt-get") {
      if (args[0] === "install" && args[1] === "--fix-broken") return { ok: true, stdout: "0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.", stderr: "" };
      if (failApt) return { ok: false, stdout: "", stderr: "E: Unable to locate package nope" };
      if (args[0] === "install") for (const name of args.filter((arg) => !arg.startsWith("-") && !arg.includes("=") && arg !== "install")) versions[name] = versions[name] ?? "1.0";
      if (args[0] === "remove" || args[0] === "purge") for (const name of args.filter((arg) => !arg.startsWith("-") && arg !== args[0])) delete versions[name];
      return { ok: true, stdout: "Reading package lists...\n1 upgraded, 2 newly installed, 0 to remove and 3 not upgraded.", stderr: "" };
    }
    return { ok: false, stdout: "", stderr: "unknown binary" };
  });
}

describe("root apt tasks", () => {
  it("validates package lists strictly", () => {
    expect(validPackageList(["htop", "git"])).toBeNull();
    expect(validPackageList([])).toContain("at least 1");
    expect(validPackageList("htop")).toContain("array");
    expect(validPackageList(["htop", "htop"])).toContain("repeat");
    expect(validPackageList(["htop; rm -rf /"])).toContain("invalid package name");
    expect(validPackageList(["-o"])).toContain("invalid package name");
    expect(validPackageList(Array.from({ length: 51 }, (_, index) => `p${index}`))).toContain("at most 50");
  });

  it("refuses a removal whose plan takes a protected package the request did not name", async () => {
    const versions = { libssl3: "3.0", "openssh-server": "9.6" };
    const base = fakeRun(versions);
    const run = vi.fn(async (binary, args, options) => (binary === "/usr/bin/apt-get" && args[0] === "-s"
      ? { ok: true, stdout: "Remv openssh-server [1:9.6p1]\nRemv libssl3:amd64 [3.0.13]\n", stderr: "" }
      : base(binary, args, options)));
    await expect(aptRemove({ packages: ["libssl3"] }, { run })).rejects.toThrow("Removing libssl3 would also remove openssh-server");
    expect(run.mock.calls.some(([binary, args]) => binary === "/usr/bin/apt-get" && args[0] === "remove")).toBe(false);
    expect(versions["openssh-server"]).toBe("9.6");
    // Named in the request, it is the owner's job already (escalation.mjs), and goes ahead.
    await expect(aptRemove({ packages: ["libssl3", "openssh-server"] }, { run })).resolves.toMatchObject({ removed: true });
    // apt.purge passes keepProtected: false; it is high and the owner's.
    await expect(aptRemove({ packages: ["libssl3"], purge: true, keepProtected: false }, { run: fakeRun({ libssl3: "3.0" }) })).resolves.toMatchObject({ purged: true });
  });

  it("says plainly when an install would have removed something", async () => {
    const base = fakeRun({});
    const run = vi.fn(async (binary, args, options) => (binary === "/usr/bin/apt-get" && args[0] === "install" && args.includes("--no-remove")
      ? { ok: false, stdout: "", stderr: "The following packages will be REMOVED:\n  systemd-timesyncd\nE: Packages need to be removed but remove is disabled." }
      : base(binary, args, options)));
    await expect(aptInstall({ packages: ["chrony"], refreshFirst: false }, { run })).rejects.toThrow("Installing chrony would remove a package that is installed now");
  });

  it("refuses an autoremove whose plan takes a protected package", async () => {
    const base = fakeRun({});
    const run = vi.fn(async (binary, args, options) => (binary === "/usr/bin/apt-get" && args[0] === "-s"
      ? { ok: true, stdout: "Purg linux-image-6.8.0-31 [6.8.0-31.31]\nPurg tailscale [1.76.1]\n", stderr: "" }
      : base(binary, args, options)));
    await expect(aptAutoremove({}, { run })).rejects.toThrow("Autoremove would remove tailscale");
    expect(run.mock.calls.some(([binary, args]) => binary === "/usr/bin/apt-get" && args[0] === "autoremove")).toBe(false);
  });

  it("parses apt summaries", () => {
    expect(aptTaskInternals.summarizeAptOutput("1 upgraded, 2 newly installed, 0 to remove and 3 not upgraded.")).toEqual({ upgraded: 1, newlyInstalled: 2, removed: 0, notUpgraded: 3 });
    expect(aptTaskInternals.summarizeAptOutput("nothing")).toBeNull();
  });

  it("updates, upgrades, installs, removes, and autoremoves with exact argument arrays", async () => {
    const versions = { htop: "3.0" };
    const run = fakeRun(versions);
    await expect(aptUpdate({}, { run })).resolves.toMatchObject({ updated: true });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["update"], expect.anything());
    // BoxPilot's hourly read fails when one source did not answer; apt alone would exit 0.
    await aptUpdate({ strict: true }, { run });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["update", "--error-on=any"], expect.anything());

    await expect(aptUpgrade({ packages: null, refreshFirst: false }, { run })).resolves.toMatchObject({ upgraded: true, scope: "all", summary: { upgraded: 1 }, packageStateRepaired: true });
    expect(run).toHaveBeenCalledWith("/usr/bin/dpkg", ["--configure", "-a", "--force-confdef", "--force-confold"], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["install", "--fix-broken", "--yes", ...confold], expect.anything());
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["upgrade", "--yes", "--with-new-pkgs", ...confold], expect.anything());
    await expect(aptUpgrade({ packages: ["htop"], refreshFirst: false }, { run })).resolves.toMatchObject({ scope: "selected", before: { htop: "3.0" } });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["install", "--yes", "--no-remove", "--only-upgrade", ...confold, "htop"], expect.anything());

    await expect(aptInstall({ packages: ["git"], refreshFirst: false }, { run })).resolves.toMatchObject({ installed: true, before: { git: null }, after: { git: "1.0" } });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["install", "--yes", "--no-remove", "--no-install-recommends", ...confold, "git"], expect.anything());

    await expect(aptRemove({ packages: ["git"], purge: true }, { run })).resolves.toMatchObject({ removed: true, purged: true, after: { git: null } });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["purge", "--yes", "--auto-remove", "git"], expect.anything());
    // A removal is planned first and its plan read, unless the caller (apt.purge, the owner's) says not to.
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["-s", "purge", "--auto-remove", "git"], expect.anything());

    await expect(aptAutoremove({}, { run })).resolves.toMatchObject({ autoremoved: true });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["autoremove", "--yes", "--purge"], expect.anything());
  });

  it("fails closed on invalid input and apt errors", async () => {
    await expect(aptInstall({ packages: ["bad name"] }, { run: fakeRun() })).rejects.toThrow("invalid package name");
    await expect(aptInstall({ packages: ["nope"], refreshFirst: false }, { run: fakeRun({}, { failApt: true }) })).rejects.toThrow("Unable to locate package");
    await expect(aptUpgrade({ packages: "htop" }, { run: fakeRun() })).rejects.toThrow("array");
  });
});

describe("root system tasks", () => {
  it("schedules a delayed reboot via systemd-run so the result can be reported first", async () => {
    const { systemReboot } = await import("./system.mjs");
    const run = vi.fn(async () => ({ ok: true, stdout: "", stderr: "" }));
    // No BoxPilot drive to get ready first; that half is tested in drive-shutdown.test.mjs.
    const prepare = async () => null;
    await expect(systemReboot({ delaySeconds: 7 }, { run, prepare })).resolves.toEqual({ scheduled: true, inSeconds: 7, drives: [], containers: null });
    expect(run).toHaveBeenCalledWith("/usr/bin/systemd-run", ["--quiet", "--on-active", "7", "--unit", "boxpilot-reboot", "/usr/bin/systemctl", "reboot"], expect.anything());
    await expect(systemReboot({ delaySeconds: 99999 }, { run, prepare })).resolves.toMatchObject({ inSeconds: 5 });
    await expect(systemReboot({}, { prepare, run: vi.fn(async () => ({ ok: false, stdout: "", stderr: "no dbus" })) })).rejects.toThrow("Could not schedule");
  });

  it("toggles unattended upgrades, installing the package only when missing", async () => {
    const written = {};
    const files = { writeFile: vi.fn(async (path, content) => { written[path] = content; }) };
    const run = fakeRun({});
    await expect(aptUnattendedSet({ enabled: true }, { run, files, exists: async () => false })).resolves.toMatchObject({ enabled: true, installedNow: true });
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["install", "--yes", "--no-install-recommends", ...confold, "unattended-upgrades"], expect.anything());
    expect(written["/etc/apt/apt.conf.d/20auto-upgrades"]).toContain('APT::Periodic::Unattended-Upgrade "1"');

    const disableRun = fakeRun({});
    await expect(aptUnattendedSet({ enabled: false }, { run: disableRun, files, exists: async () => true })).resolves.toMatchObject({ enabled: false, installedNow: false });
    expect(disableRun).not.toHaveBeenCalledWith("/usr/bin/apt-get", expect.anything(), expect.anything());
    expect(written["/etc/apt/apt.conf.d/20auto-upgrades"]).toBe('APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "0";\n');
    await expect(aptUnattendedSet({ enabled: "yes" }, { run, files })).rejects.toThrow("true or false");
  });
});

describe("taking over needrestart's job without inheriting its timing", () => {
  // Ubuntu's needrestart auto-restarts services running pre-upgrade libraries, BoxPilot included,
  // which killed the web service in the middle of the very upgrade job it was waiting on and the
  // successful upgrade was recorded as failed. The tasks suspend the hook and do the restarts
  // themselves: everything else immediately, BoxPilot by the helper once the job's result has
  // landed and the work beside it has finished.
  const sweepRun = ({ listed = "", scanOk = true } = {}) => {
    const calls = [];
    const run = vi.fn(async (binary, args, options = {}) => {
      calls.push({ binary, args, options });
      if (binary === "/usr/bin/dpkg") return { ok: true, stdout: "", stderr: "" };
      if (binary === "/usr/bin/apt-get") return { ok: true, stdout: "1 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.", stderr: "" };
      if (binary === "/usr/sbin/needrestart" && args[0] === "--help") return { ok: true, stdout: "", stderr: "" };
      if (binary === "/usr/sbin/needrestart") return scanOk ? { ok: true, stdout: listed, stderr: "" } : { ok: false, stdout: "", stderr: "boom" };
      if (binary === "/usr/bin/systemctl") return { ok: true, stdout: "", stderr: "" };
      if (binary === "/usr/bin/systemd-run") return { ok: true, stdout: "", stderr: "" };
      return { ok: false, stdout: "", stderr: "unknown binary" };
    });
    return { run, calls };
  };

  it("suspends the needrestart hook on every apt invocation", async () => {
    const { run, calls } = sweepRun();
    await aptUpgrade({ packages: null, refreshFirst: true }, { run });
    const aptCalls = calls.filter((call) => call.binary === "/usr/bin/apt-get");
    expect(aptCalls.length).toBeGreaterThan(1);
    for (const call of aptCalls) expect(call.options.env).toMatchObject({ NEEDRESTART_SUSPEND: "1" });
  });

  it("restarts stale services itself, except BoxPilot, which it names for the helper to restart", async () => {
    const { run, calls } = sweepRun({ listed: "NEEDRESTART-SVC: cron.service\nNEEDRESTART-SVC: boxpilot.service\nNEEDRESTART-SVC: dbus.service\nNEEDRESTART-SVC: boxpilot-helper.service\n" });
    const log = vi.fn();
    const result = await aptUpgrade({ packages: null, refreshFirst: false }, { run, log });

    const restarts = calls.filter((call) => call.binary === "/usr/bin/systemctl" && call.args[0] === "restart");
    expect(restarts.map((call) => call.args[1]).sort()).toEqual(["cron.service", "dbus.service"]);
    // The whole point: BoxPilot's own units are never restarted in-line, where the restart would
    // kill the process waiting on this task and orphan the job.
    expect(restarts.some((call) => call.args.some((arg) => /^boxpilot/.test(arg)))).toBe(false);

    // Nor on a blind timer: 30 seconds later it killed whatever had started behind the upgrade, mid
    // compose up. The helper restarts them once its work has drained (self-restart.mjs).
    expect(calls.some((call) => call.binary === "/usr/bin/systemd-run")).toBe(false);
    expect(result).toMatchObject({
      servicesNeedingRestart: ["boxpilot-helper.service", "boxpilot.service", "cron.service", "dbus.service"],
      servicesRestarted: ["cron.service", "dbus.service"],
      selfRestartNeeded: ["boxpilot.service", "boxpilot-helper.service"],
    });
    expect(log.mock.calls.some(([line]) => /needs a restart/.test(line))).toBe(true);
  });

  it("re-executes the manager and leaves unknown restart scripts for manual attention", async () => {
    const { run, calls } = sweepRun({ listed: "NEEDRESTART-SVC: systemd-manager\nNEEDRESTART-SVC: systemd-user\nNEEDRESTART-SVC: cron.service\n" });
    const result = await aptUpgrade({ packages: null, refreshFirst: false }, { run });
    expect(calls.filter((call) => call.binary === "/usr/bin/systemctl").map((call) => call.args)).toEqual([["restart", "cron.service"], ["daemon-reexec"]]);
    expect(result.servicesRestarted).toEqual(["cron.service", "systemd-manager"]);
    expect(result.servicesNeedingRestart).toContain("systemd-user");
  });

  it("restarts nothing on a failed scan, rather than guessing", async () => {
    const { run, calls } = sweepRun({ scanOk: false });
    const result = await aptUpgrade({ packages: null, refreshFirst: false }, { run });
    expect(calls.filter((call) => call.binary === "/usr/bin/systemctl")).toEqual([]);
    expect(result).toMatchObject({ servicesNeedingRestart: null, servicesRestarted: [], selfRestartNeeded: [] });
  });

  it("names only BoxPilot's web service when the helper is not stale", async () => {
    const { run, calls } = sweepRun({ listed: "NEEDRESTART-SVC: boxpilot.service\n" });
    const result = await aptUpgrade({ packages: null, refreshFirst: false }, { run });
    expect(calls.some((call) => call.binary === "/usr/bin/systemd-run")).toBe(false);
    expect(result.selfRestartNeeded).toEqual(["boxpilot.service"]);
  });

  it("skips the sweep quietly where needrestart is not installed", async () => {
    const versions = { htop: "3.0" };
    const run = fakeRun(versions); // answers "unknown binary" for needrestart
    const result = await aptUpgrade({ packages: ["htop"], refreshFirst: false }, { run });
    expect(result).toMatchObject({ servicesNeedingRestart: null, servicesRestarted: [], selfRestartNeeded: [] });
  });
});

describe("dedicated package repair", () => {
  it.each(["busy", "unknown", "invalid"])("does no mutation when execution-time diagnosis is %s", async (status) => {
    const run = vi.fn();
    await expect(aptRepair({}, { run, inspect: async () => ({ status }) })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });
  it("does nothing to an already healthy package state", async () => {
    const run = vi.fn();
    expect(await aptRepair({}, { run, inspect: async () => ({ status: "healthy" }) })).toMatchObject({ changed: false, verified: true });
    expect(run).not.toHaveBeenCalled();
  });
  it("preserves package-removal protection, suppresses needrestart in both steps and verifies the result", async () => {
    const run = fakeRun();
    const inspect = vi.fn().mockResolvedValueOnce({ status: "needs-repair" }).mockResolvedValueOnce({ status: "healthy" });
    expect(await aptRepair({}, { run, inspect })).toMatchObject({ repaired: true, verified: true });
    expect(run).toHaveBeenCalledWith("/usr/bin/dpkg", ["--configure", "-a", "--force-confdef", "--force-confold"], expect.objectContaining({ env: expect.objectContaining({ NEEDRESTART_SUSPEND: "1" }) }));
    expect(run).toHaveBeenCalledWith("/usr/bin/apt-get", ["install", "--fix-broken", "--yes", "--no-remove", ...confold], expect.objectContaining({ env: expect.objectContaining({ NEEDRESTART_SUSPEND: "1" }) }));
  });
  it("does not label successful commands as a repaired system when verification still fails", async () => {
    await expect(aptRepair({}, { run: fakeRun(), inspect: async () => ({ status: "needs-repair" }) })).rejects.toThrow("could not verify");
    await expect(aptRepair({ shell: "sh" }, { run: vi.fn() })).rejects.toThrow("no parameters");
  });
});
