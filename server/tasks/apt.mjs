/**
 * Root-side APT tasks executed by scripts/boxpilot-run.mjs inside boxpilot-run@.service
 * (which has network access, unlike the helper). Each task validates its own parameters
 * again — the spec file is written by the helper, but defense in depth is cheap.
 */
import { access } from "node:fs/promises";
import { writeFileDurably as writeFile } from "../durable-file.mjs";
import { fixedRun } from "../exec.mjs";
import { parseNeedrestart } from "../needrestart.mjs";
import { inspectPackageHealth } from "../package-health.mjs";

export const packageNamePattern = /^[a-z0-9][a-z0-9+.-]{0,99}$/;
const aptGet = "/usr/bin/apt-get";
const needrestartBinary = "/usr/sbin/needrestart";
const systemctl = "/usr/bin/systemctl";
/**
 * apt runs with needrestart's hook suspended (NEEDRESTART_SUSPEND is its documented off switch).
 *
 * Ubuntu server ships needrestart in automatic mode: after an upgrade it restarts every service
 * whose libraries changed, and BoxPilot's own services are such services whenever libc or openssl
 * moves. So the upgrade job killed the web process that was waiting on it, startup recovery marked
 * the job failed, and the owner was shown a failed upgrade that had in fact succeeded — every
 * time an upgrade mattered. Seen live at 11:12:32 on a real machine: the task logged "completed"
 * one second after the service waiting for it was stopped.
 *
 * Suspending the hook does not mean skipping the restarts. The task takes them over after apt is
 * done: everything else immediately, BoxPilot itself by the helper once the job's result has been
 * recorded and the work beside it has finished, instead of in the middle of either.
 */
const aptEnvironment = { NEEDRESTART_SUSPEND: "1", DEBIAN_FRONTEND: "noninteractive" };

/**
 * A package whose shipped configuration file changed asks, at configure time, whether to keep the
 * operator's edited copy or take the maintainer's. DEBIAN_FRONTEND covers debconf, not that prompt,
 * which dpkg puts on a terminal the runner has not got: the package was left unpacked and
 * unconfigured (`iU`), apt refused every later change, and the System page could only say "Repair".
 * systemd-resolved did exactly that on a host whose resolved.conf turns the stub listener off for
 * Pi-hole. Keep the operator's file (confold) and take the maintainer's only where nothing was
 * edited (confdef): the answers an operator at the terminal gives.
 */
const keepConffiles = ["--force-confdef", "--force-confold"];
const aptKeepConffiles = keepConffiles.flatMap((option) => ["-o", `Dpkg::Options::=${option}`]);

/** Restart what the upgrade left stale: everything now, and name BoxPilot's own units for the helper. */
async function restartStaleServices(run, log = null) {
  const present = await run(needrestartBinary, ["--help"], { timeout: 15_000 }).then((result) => result.ok, () => false);
  if (!present) return { servicesNeedingRestart: null, servicesRestarted: [], selfRestartNeeded: [] };
  const scan = await run(needrestartBinary, ["-b"], { timeout: 120_000, maxBuffer: 2 * 1024 * 1024 });
  if (!scan.ok) return { servicesNeedingRestart: null, servicesRestarted: [], selfRestartNeeded: [] };
  const listed = parseNeedrestart(scan.stdout);
  const own = ["boxpilot.service", "boxpilot-helper.service"].filter((unit) => listed.includes(unit));
  const others = listed.filter((unit) => !own.includes(unit));
  const restarted = [];
  for (const unit of others) {
    // needrestart also emits script markers, which are not systemd unit names.
    const args = unit === "systemd-manager" ? ["daemon-reexec"]
      : /^[A-Za-z0-9:._@\\-]{1,200}\.service$/.test(unit) ? ["restart", unit] : null;
    if (!args) {
      log?.(`${unit} needs attention; reboot the server to refresh remaining processes.`, "stderr");
      continue;
    }
    const result = await run(systemctl, args, { timeout: 120_000 });
    if (result.ok) { restarted.push(unit); log?.(`Restarted ${unit}, which was running pre-upgrade libraries`, "stdout"); }
    else log?.(`Could not restart ${unit}: ${result.stderr.split("\n").slice(-1)[0]}`, "stderr");
  }
  // BoxPilot's own units are named, not restarted: the helper restarts them once this job and the
  // work beside it have finished, and holds back anything new until it has (self-restart.mjs). A
  // timer here, 30 seconds out, killed whatever had started behind the job in the meantime.
  if (own.length) log?.(`BoxPilot itself (${own.join(", ")}) is running pre-upgrade libraries and needs a restart.`, "stdout");
  return { servicesNeedingRestart: listed, servicesRestarted: restarted, selfRestartNeeded: own };
}
const dpkgQuery = "/usr/bin/dpkg-query";
const rebootRequiredPath = "/run/reboot-required";

/** Wrap a runner so every command streams its output to `log` (if given). */
function withLog(run, log) {
  if (typeof log !== "function") return run;
  return (binary, args, options = {}) => {
    log(`$ ${[binary, ...args].join(" ")}`, "stdout");
    return run(binary, args, { ...options, onLine: log });
  };
}

/** Updating names what is installed already: a server months behind has more than fifty waiting. */
export const mostUpgrades = 400;

export function validPackageList(value, { min = 1, max = 50 } = {}) {
  if (!Array.isArray(value)) return "must be an array of package names";
  if (value.length < min) return `must list at least ${min} package${min === 1 ? "" : "s"}`;
  if (value.length > max) return `must list at most ${max} packages`;
  if (new Set(value).size !== value.length) return "must not repeat a package";
  if (!value.every((name) => typeof name === "string" && packageNamePattern.test(name))) return "contains an invalid package name";
  return null;
}

async function installedVersions(run, packages) {
  const versions = {};
  for (const name of packages) {
    const result = await run(dpkgQuery, ["--show", "--showformat=${Status}\t${Version}", name], { timeout: 10_000 });
    const [status, version] = result.ok ? result.stdout.split("\t", 2) : [];
    versions[name] = status === "install ok installed" ? version : null;
  }
  return versions;
}

async function rebootRequired() {
  try { await access(rebootRequiredPath); return true; } catch { return false; }
}

function summarizeAptOutput(stdout) {
  const match = stdout.match(/^(\d+) upgraded, (\d+) newly installed, (\d+) to remove and (\d+) not upgraded\.$/m);
  return match ? { upgraded: Number(match[1]), newlyInstalled: Number(match[2]), removed: Number(match[3]), notUpgraded: Number(match[4]) } : null;
}

/**
 * Finish any interrupted dpkg run and repair unmet dependencies (both idempotent no-ops on a
 * healthy system). apt refuses to upgrade/install while packages are half-configured or broken,
 * so every mutation runs this first instead of telling the operator to use a terminal.
 */
export async function repairPackageState({ run: baseRun = fixedRun, log = null, allowRemovals = true } = {}) {
  const run = withLog(baseRun, log);
  // Budget: the apt.upgrade task allows 180 min; these inner limits sum to less so a stuck step fails inside the job instead of outliving it.
  const configure = await run("/usr/bin/dpkg", ["--configure", "-a", ...keepConffiles], { timeout: 20 * 60_000, maxBuffer: 8 * 1024 * 1024, env: aptEnvironment });
  const fixBroken = await run(aptGet, ["install", "--fix-broken", "--yes", ...(allowRemovals ? [] : ["--no-remove"]), ...aptKeepConffiles], { timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, env: aptEnvironment });
  return {
    ok: configure.ok && fixBroken.ok,
    configured: configure.ok,
    fixedBroken: fixBroken.ok,
    detail: [configure, fixBroken].filter((result) => !result.ok).map((result) => result.stderr.split("\n").slice(-2).join(" ")).join(" | ") || null,
  };
}

/** A dedicated repair repeats the diagnosis at execution time and verifies the final state. */
export async function aptRepair(parameters = {}, { run: baseRun = fixedRun, log = null, inspect = inspectPackageHealth } = {}) {
  if (!parameters || Object.keys(parameters).length) throw new Error("Package repair accepts no parameters");
  const run = withLog(baseRun, log);
  const before = await inspect({ run });
  if (before.status === "busy") throw new Error("Another package manager is running. Let it finish, then check package recovery again.");
  if (before.status === "unknown") throw new Error("Package recovery checks could not finish. Review the diagnosis before retrying.");
  if (before.status === "healthy") return { repaired: false, verified: true, changed: false, before, after: before };
  if (before.status !== "needs-repair") throw new Error("Package recovery returned an invalid diagnosis");
  const repair = await repairPackageState({ run, allowRemovals: false });
  const after = await inspect({ run });
  if (after.status !== "healthy") throw new Error(`Package recovery could not verify a healthy state. ${repair.detail ?? "Run Check package recovery for the remaining problem."}`);
  return { repaired: true, verified: true, changed: true, before, after, repair, rebootRequired: await rebootRequired() };
}


/**
 * `apt-get update`. It exits 0 when a repository did not answer, keeping that one's old list; `strict`
 * makes that a failure, for a read that is going to be called current.
 */
export async function aptUpdate(parameters = {}, { run: baseRun = fixedRun, log = null } = {}) {
  const run = withLog(baseRun, log);
  const result = await run(aptGet, ["update", ...(parameters.strict === true ? ["--error-on=any"] : [])], { timeout: 10 * 60_000, env: aptEnvironment });
  if (!result.ok) throw new Error(`apt-get update failed: ${result.stderr.split("\n").slice(-3).join(" ")}`);
  return { updated: true, rebootRequired: await rebootRequired() };
}

/**
 * Packages whose removal cuts off SSH, Tailscale or the firewall, or takes sudo, systemd or Docker
 * with it. apt-get reads a trailing "-" on an install as a removal and a trailing "+" on a removal as
 * an install, so the name is compared without either.
 */
export const protectedPackages = Object.freeze(["openssh-server", "openssh-client", "openssh-sftp-server", "ssh", "ufw", "nftables", "iptables", "fail2ban", "tailscale", "sudo", "systemd", "systemd-sysv", "docker-ce", "docker.io", "containerd", "containerd.io", "netplan.io"]);
export const packageBase = (name) => String(name ?? "").replace(/[-+]$/, "").replace(/:[a-z0-9-]+$/, "");

/** Upgrade everything (`--with-new-pkgs upgrade`) or only the listed packages (`install --only-upgrade`). */
export async function aptUpgrade({ packages = null, refreshFirst = true } = {}, { run: baseRun = fixedRun, log = null } = {}) {
  const run = withLog(baseRun, log);
  if (packages !== null) { const problem = validPackageList(packages, { max: mostUpgrades }); if (problem) throw new Error(`packages ${problem}`); }
  const repair = await repairPackageState({ run });
  if (refreshFirst) await aptUpdate({}, { run });
  const before = packages ? await installedVersions(run, packages) : {};
  // --no-remove: a name ending in "-" is a removal to apt, and an upgrade removes nothing. `upgrade`
  // itself never removes a package; it holds one back instead.
  const args = packages ? ["install", "--yes", "--no-remove", "--only-upgrade", ...aptKeepConffiles, ...packages] : ["upgrade", "--yes", "--with-new-pkgs", ...aptKeepConffiles];
  const result = await run(aptGet, args, { timeout: 110 * 60_000, maxBuffer: 8 * 1024 * 1024, env: aptEnvironment });
  if (!result.ok) throw new Error(`apt-get ${args[0]} failed: ${result.stderr.split("\n").slice(-3).join(" ")}`);
  const after = packages ? await installedVersions(run, packages) : {};
  const staleness = await restartStaleServices(run, log);
  return { upgraded: true, scope: packages ? "selected" : "all", packages: packages ?? [], before, after, summary: summarizeAptOutput(result.stdout), packageStateRepaired: repair.ok, rebootRequired: await rebootRequired(), ...staleness };
}

/**
 * Install packages without recommends.
 * @param {{ packages?: string[], refreshFirst?: boolean }} [parameters]
 */
export async function aptInstall({ packages, refreshFirst = true } = {}, { run: baseRun = fixedRun, log = null } = {}) {
  const run = withLog(baseRun, log);
  const problem = validPackageList(packages); if (problem) throw new Error(`packages ${problem}`);
  await repairPackageState({ run });
  if (refreshFirst) await aptUpdate({}, { run });
  const before = await installedVersions(run, packages);
  // --no-remove: a package that Conflicts with an installed one makes apt remove that one, which is
  // apt.remove (or, for SSH and the firewall, a high job) by another door. apt refuses instead.
  const result = await run(aptGet, ["install", "--yes", "--no-remove", "--no-install-recommends", ...aptKeepConffiles, ...packages], { timeout: 60 * 60_000, maxBuffer: 8 * 1024 * 1024, env: aptEnvironment });
  if (!result.ok && /remove is disabled|Packages need to be removed/i.test(result.stderr)) throw new Error(`Installing ${packages.join(", ")} would remove a package that is installed now (one it replaces or conflicts with), so nothing was installed. Remove that package first, then install.`);
  if (!result.ok) throw new Error(`apt-get install failed: ${result.stderr.split("\n").slice(-3).join(" ")}`);
  const after = await installedVersions(run, packages);
  const missing = packages.filter((name) => !after[name]);
  if (missing.length) throw new Error(`apt-get reported success but ${missing.join(", ")} is not installed`);
  const staleness = await restartStaleServices(run, log);
  return { installed: true, packages, before, after, summary: summarizeAptOutput(result.stdout), rebootRequired: await rebootRequired(), ...staleness };
}

/**
 * The protected packages apt's own plan (`apt-get -s`) would remove that the request did not name.
 * Throws when apt cannot plan it, which is refused like any other failure: nothing has run.
 */
async function protectedInPlan(run, args, named) {
  const plan = await run(aptGet, ["-s", ...args], { timeout: 5 * 60_000, maxBuffer: 8 * 1024 * 1024, env: aptEnvironment });
  if (!plan.ok) throw new Error(`apt-get could not plan it: ${plan.stderr.split("\n").slice(-3).join(" ")}`);
  const asked = new Set(named.map(packageBase));
  const taken = [...new Set(plan.stdout.split("\n").map((line) => /^(?:Remv|Purg) (\S+)/.exec(line)?.[1]).filter(Boolean).map(packageBase))];
  return taken.filter((name) => protectedPackages.includes(name) && !asked.has(name));
}

/**
 * Remove (or purge) packages, then autoremove what they pulled in.
 * @param {{ packages?: string[], purge?: boolean, autoremove?: boolean, keepProtected?: boolean }} [parameters]
 */
export async function aptRemove({ packages, purge = false, autoremove = true, keepProtected = true } = {}, { run: baseRun = fixedRun, log = null } = {}) {
  const run = withLog(baseRun, log);
  const problem = validPackageList(packages); if (problem) throw new Error(`packages ${problem}`);
  await repairPackageState({ run });
  const verb = purge ? "purge" : "remove";
  // Removing a library takes everything that depends on it: libssl3 takes openssh-server. A protected
  // package named in the request already made the job the owner's (escalation.mjs); one apt would
  // take along without being named is refused, from apt's own plan, before anything is removed.
  if (keepProtected) {
    const alongside = await protectedInPlan(run, [verb, ...(autoremove ? ["--auto-remove"] : []), ...packages], packages);
    if (alongside.length) throw new Error(`Removing ${packages.join(", ")} would also remove ${alongside.join(", ")}, which keeps SSH, Tailscale, the firewall, sudo, systemd or Docker working. Nothing was removed. Removing ${alongside.length === 1 ? "it" : "them"} is the owner's, by name.`);
  }
  const before = await installedVersions(run, packages);
  const result = await run(aptGet, [verb, "--yes", ...(autoremove ? ["--auto-remove"] : []), ...packages], { timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, env: aptEnvironment });
  if (!result.ok) throw new Error(`apt-get ${purge ? "purge" : "remove"} failed: ${result.stderr.split("\n").slice(-3).join(" ")}`);
  const after = await installedVersions(run, packages);
  const remaining = packages.filter((name) => after[name]);
  if (remaining.length) throw new Error(`apt-get reported success but ${remaining.join(", ")} is still installed`);
  return { removed: true, purged: purge, packages, before, after, summary: summarizeAptOutput(result.stdout), rebootRequired: await rebootRequired() };
}

/** `apt-get autoremove --purge`. */
export async function aptAutoremove(_parameters = {}, { run: baseRun = fixedRun, log = null } = {}) {
  const run = withLog(baseRun, log);
  // A protected package marked automatic and no longer needed would go with the rest.
  const alongside = await protectedInPlan(run, ["autoremove", "--purge"], []);
  if (alongside.length) throw new Error(`Autoremove would remove ${alongside.join(", ")}, which keeps SSH, Tailscale, the firewall, sudo, systemd or Docker working. Nothing was removed. Mark ${alongside.length === 1 ? "it" : "them"} as installed by hand (apt-mark manual), or remove ${alongside.length === 1 ? "it" : "them"} by name as the owner.`);
  const result = await run(aptGet, ["autoremove", "--yes", "--purge"], { timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024, env: aptEnvironment });
  if (!result.ok) throw new Error(`apt-get autoremove failed: ${result.stderr.split("\n").slice(-3).join(" ")}`);
  return { autoremoved: true, summary: summarizeAptOutput(result.stdout), rebootRequired: await rebootRequired() };
}

const autoUpgradesPath = "/etc/apt/apt.conf.d/20auto-upgrades";

/**
 * Turn nightly unattended security upgrades on or off, installing the package when needed.
 * @param {{ enabled?: boolean }} [parameters]
 */
export async function aptUnattendedSet({ enabled } = {}, { run: baseRun = fixedRun, log = null, files = { writeFile }, exists = (target) => access(target).then(() => true, () => false) } = {}) {
  if (typeof enabled !== "boolean") throw new Error("enabled must be true or false");
  const run = withLog(baseRun, log);
  let installedNow = false;
  if (enabled && !(await exists("/usr/bin/unattended-upgrade"))) {
    await repairPackageState({ run });
    const install = await run(aptGet, ["install", "--yes", "--no-install-recommends", ...aptKeepConffiles, "unattended-upgrades"], { timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024 , env: aptEnvironment });
    if (!install.ok) throw new Error(`Could not install unattended-upgrades: ${install.stderr.split("\n").slice(-3).join(" ")}`);
    installedNow = true;
  }
  const value = enabled ? "1" : "0";
  // The lists are refreshed either way: without that, "up to date" is read from an old list.
  await files.writeFile(autoUpgradesPath, `APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "${value}";\n`);
  log?.(`Wrote ${autoUpgradesPath} with Unattended-Upgrade "${value}"`, "stdout");
  return { enabled, installedNow, configPath: autoUpgradesPath };
}

export const aptTaskInternals = { installedVersions, summarizeAptOutput };
