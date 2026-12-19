import { access, readFile } from "node:fs/promises";
import { writeManagedFile as writeFile } from "../managed-files.mjs";
import { fixedRun } from "../exec.mjs";
import { prepareDrivesForReboot, resumeAfterCancelledReboot } from "./drive-shutdown.mjs";

/**
 * Root-side system tasks executed by scripts/boxpilot-run.mjs inside boxpilot-run@.service.
 * The helper runs with ProtectSystem=strict and PrivateNetwork=true, so anything that writes
 * under /etc or talks to hostnamed/timedated lands here. Each task re-validates its parameters.
 */

export const hostnamePattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
export const timezonePattern = /^[A-Za-z_][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;
const hostsPath = "/etc/hosts";
const sysctlDropInPath = "/etc/sysctl.d/99-boxpilot.conf";

/**
 * Get BoxPilot's drives ready, then schedule a reboot a few seconds out so the runner can still
 * write its result file and the helper can report success before the machine goes down.
 *
 * The drives first (M26): the containers using them are stopped, everything is synced, and each
 * drive is unmounted while nothing is writing to it, with the job log saying which let go and what
 * held on to any that did not. That does not depend on fstab having the Docker ordering yet, and a
 * failure in it never stops the reboot: the shutdown unmounts whatever is left, as it always has.
 */
const rebootRequiredPath = "/run/reboot-required";

/**
 * Whether an installed update asks for a restart (M59), as Ubuntu says it: the flag file, and beside
 * it the packages that set it, one name a line. Null when the flag could not be read at all.
 * @param {{ exists?: (file: string) => Promise<boolean | null>, readText?: (file: string) => Promise<string> }} [dependencies]
 */
export async function rebootRequired({ exists = (file) => access(file).then(() => true, (error) => (error?.code === "ENOENT" ? false : null)), readText = (file) => readFile(file, "utf8") } = {}) {
  const required = await exists(rebootRequiredPath);
  if (required !== true) return { required };
  const listed = await readText(`${rebootRequiredPath}.pkgs`).catch(() => "");
  const packages = [...new Set(String(listed).split("\n").map((line) => line.trim()).filter((line) => /^[a-z0-9][a-z0-9+.-]{0,99}$/.test(line)))].slice(0, 40);
  return { required: true, packages };
}

/**
 * @param {{ delaySeconds?: number, onlyIfRequired?: boolean }} [parameters] onlyIfRequired (M59): the
 *   reboot night, which restarts only when an update asks for it and otherwise touches nothing.
 */
export function systemReboot(parameters = {}, dependencies = {}) {
  return stopTheServer("reboot", parameters, dependencies);
}

/**
 * Power the server off (M63), getting the drives ready as a restart does, and then putting their
 * disks to sleep (prepareDrivesForReboot with occasion "shutdown"). Nothing brings it back but a
 * person at the power button, Wake-on-LAN or the board's own power-on setting.
 *
 * A drive that will not let go stops it: everything is put back and the job fails naming what
 * holds the drive, because a disk still mounted cannot be put to sleep, and a power-off is planned,
 * not urgent. `evenIfInUse` powers off regardless, which the shutdown then deals with as it always
 * has. The UPS's low-battery shutdown never stops (scripts/boxpilot-ups-shutdown.mjs).
 * @param {{ delaySeconds?: number, evenIfInUse?: boolean }} [parameters]
 */
export function systemPowerOff({ delaySeconds = 5, evenIfInUse = false } = {}, dependencies = {}) {
  return stopTheServer("poweroff", { delaySeconds, evenIfInUse }, dependencies);
}

/**
 * @param {"reboot" | "poweroff"} verb
 * @param {{ delaySeconds?: number, onlyIfRequired?: boolean, evenIfInUse?: boolean }} parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream: string) => void) | null, prepare?: typeof prepareDrivesForReboot, resume?: typeof resumeAfterCancelledReboot, required?: typeof rebootRequired }} dependencies
 */
async function stopTheServer(verb, { delaySeconds = 5, onlyIfRequired = false, evenIfInUse = false }, { run = fixedRun, log = null, prepare = prepareDrivesForReboot, resume = resumeAfterCancelledReboot, required = rebootRequired }) {
  const noun = verb === "poweroff" ? "power-off" : "reboot";
  const delay = Number.isInteger(delaySeconds) && delaySeconds >= 2 && delaySeconds <= 300 ? delaySeconds : 5;
  let asked = null;
  if (onlyIfRequired === true) {
    asked = await required();
    if (asked.required === null) throw new Error("Could not read whether an update asks for a restart, so the server was left running");
    if (!asked.required) {
      log?.("No installed update asks for a restart, so the server was left running.", "stdout");
      return { scheduled: false, required: false };
    }
    log?.(`An update asks for a restart${asked.packages?.length ? `: ${asked.packages.join(", ")}` : ""}.`, "stdout");
  }
  let prepared = null;
  try {
    prepared = await prepare({}, { run, log, occasion: verb === "poweroff" ? "shutdown" : "reboot" });
  } catch (error) {
    log?.(`Could not get the drives ready (${error.message}); ${verb === "poweroff" ? "powering off" : "rebooting"} anyway, which unmounts them as it always has`, "stderr");
  }
  const held = (prepared?.drives ?? []).filter((drive) => drive.state === "busy" || drive.state === "out-of-time");
  if (verb === "poweroff" && held.length && evenIfInUse !== true) {
    const resumed = await resume(prepared, { run, log }).catch((error) => ({ error }));
    const why = (drive) => {
      if (drive.state === "out-of-time") return "was not reached before the time for getting the drives ready ran out";
      return drive.holders?.length ? `is in use by ${drive.holders.map((holder) => `${holder.command} (${holder.pid})`).join(", ")}` : "did not unmount";
    };
    const holding = held.map((drive) => `${drive.mountpoint} ${why(drive)}`).join("; ");
    throw new Error(`Did not power off: ${holding}. Close what holds it and power off again, or choose to power off even if a drive is in use${afterResume(resumed)}`);
  }
  log?.(`Scheduling ${noun} in ${delay}s`, "stdout");
  const result = await run("/usr/bin/systemd-run", ["--quiet", "--on-active", String(delay), "--unit", `boxpilot-${verb}`, "/usr/bin/systemctl", verb], { timeout: 30_000 });
  if (!result.ok) {
    const resumed = prepared ? await resume(prepared, { run, log }).catch((error) => ({ error })) : null;
    throw new Error(`Could not schedule the ${noun}: ${result.stderr.split("\n").slice(-2).join(" ")}${afterResume(resumed)}`);
  }
  return {
    scheduled: true,
    inSeconds: delay,
    ...(asked ? { required: true, packages: asked.packages ?? [] } : {}),
    drives: (prepared?.drives ?? []).map(({ mountpoint, state, holders, volumeDirty }) => ({ mountpoint, state, holders, volumeDirty })),
    ...(prepared?.disks ? { disks: prepared.disks.map(({ disk, mountpoints, state }) => ({ disk, mountpoints, state })) } : {}),
    containers: prepared?.containers ?? null,
  };
}

/**
 * The end of the error for a reboot that could not be scheduled: what putting the drives and Docker
 * back did, as it happened. It used to say "The drives were mounted again and Docker was started"
 * whatever the resume had done.
 */
export function afterResume(resumed) {
  if (!resumed) return "";
  if (resumed.error) return `. Putting the drives and Docker back failed as well (${resumed.error.message}); reconnect the drives from Repair and start docker.service from Services, or reboot.`;
  const drives = resumed.drives ?? [];
  const failed = drives.filter((drive) => !drive.ok);
  if (failed.length) {
    const which = failed.map((drive) => `${drive.mountpoint} did not mount again (${String(drive.reason ?? "").replace(/[.\s]+$/, "")})`).join("; ");
    return resumed.docker === "left-stopped"
      ? `. ${which}, so Docker was left stopped and no app writes into the empty folder instead. Reconnect the drive from Repair, then start docker.service from Services, or reboot.`
      : `. ${which}. Reconnect the drive from Repair, or reboot.`;
  }
  const remounted = drives.some((drive) => drive.remounted);
  if (resumed.docker === "failed") return `. ${remounted ? "The drives were mounted again, but Docker" : "Docker"} did not start again (${String(resumed.dockerError ?? "").replace(/[.\s]+$/, "") || "see its journal"}); start docker.service from Services.`;
  if (remounted && resumed.docker === "started") return ". The drives were mounted again and Docker was started.";
  if (remounted) return ". The drives were mounted again.";
  if (resumed.docker === "started") return ". Docker was started again.";
  return "";
}

/** Replace the 127.0.1.1 line Ubuntu uses for the host's own name; append one if missing. */
export function rewriteHostsFile(content, hostname) {
  const lines = String(content ?? "").split("\n");
  const index = lines.findIndex((line) => /^127\.0\.1\.1\s/.test(line));
  const entry = `127.0.1.1\t${hostname}`;
  if (index === -1) {
    while (lines.length && lines.at(-1) === "") lines.pop();
    lines.push(entry, "");
  } else {
    lines[index] = entry;
  }
  return lines.join("\n");
}

/** @param {{ hostname?: string }} [parameters] */
export async function setHostname({ hostname } = {}, { run = fixedRun, log = null, files = { readFile, writeFile } } = {}) {
  if (typeof hostname !== "string" || hostname.length > 253 || !hostnamePattern.test(hostname)) throw new Error("Hostname must be lower-case letters, digits, and hyphens (dot-separated labels allowed)");
  const previous = (await files.readFile("/etc/hostname", "utf8").catch(() => "")).trim() || null;
  log?.(`$ hostnamectl set-hostname ${hostname}`, "stdout");
  const result = await run("/usr/bin/hostnamectl", ["set-hostname", hostname], { timeout: 30_000 });
  if (!result.ok) throw new Error(`hostnamectl failed: ${result.stderr.split("\n").slice(-2).join(" ")}`);
  try {
    const hosts = await files.readFile(hostsPath, "utf8");
    await files.writeFile(hostsPath, rewriteHostsFile(hosts, hostname));
    log?.(`Updated ${hostsPath} 127.0.1.1 entry`, "stdout");
  } catch (error) {
    log?.(`Could not update ${hostsPath}: ${error.message}`, "stderr");
  }
  return { hostname, previous };
}

/** @param {{ timezone?: string }} [parameters] */
export async function setTimezone({ timezone } = {}, { run = fixedRun, log = null, exists = (target) => access(target).then(() => true, () => false) } = {}) {
  if (typeof timezone !== "string" || timezone.length > 64 || !timezonePattern.test(timezone)) throw new Error("Time zone must be an IANA name like Europe/Berlin");
  if (!(await exists(`/usr/share/zoneinfo/${timezone}`))) throw new Error(`Time zone ${timezone} is not installed on this system`);
  log?.(`$ timedatectl set-timezone ${timezone}`, "stdout");
  const result = await run("/usr/bin/timedatectl", ["set-timezone", timezone], { timeout: 30_000 });
  if (!result.ok) throw new Error(`timedatectl failed: ${result.stderr.split("\n").slice(-2).join(" ")}`);
  return { timezone };
}

/** Replace or append one `key = value` line in a sysctl drop-in, preserving everything else. */
export function rewriteSysctlDropIn(content, key, value) {
  const lines = String(content ?? "").split("\n").filter((line, index, all) => !(line === "" && index === all.length - 1));
  const pattern = new RegExp(`^\\s*${key.replaceAll(".", "\\.")}\\s*=`);
  const entry = `${key} = ${value}`;
  const index = lines.findIndex((line) => pattern.test(line));
  if (index === -1) {
    if (lines.length === 0) lines.push("# Managed by BoxPilot (System page). Other lines are preserved.");
    lines.push(entry);
  } else {
    lines[index] = entry;
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Set the system LANG to an already-generated locale.
 * @param {{ locale?: string }} [parameters]
 */
export async function setLocale({ locale } = {}, { run = fixedRun, log = null } = {}) {
  if (typeof locale !== "string" || !/^[A-Za-z][A-Za-z0-9_.@-]{1,31}$/.test(locale)) throw new Error("Locale is invalid");
  const generated = await run("/usr/bin/locale", ["-a"], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
  const available = generated.ok ? generated.stdout.split("\n").map((line) => line.trim()) : [];
  if (!available.includes(locale)) throw new Error(`Locale ${locale} is not generated on this system`);
  log?.(`$ update-locale LANG=${locale}`, "stdout");
  const result = await run("/usr/sbin/update-locale", [`LANG=${locale}`], { timeout: 30_000 });
  if (!result.ok) throw new Error(`update-locale failed: ${result.stderr.split("\n").slice(-2).join(" ")}`);
  return { locale, appliesTo: "new sessions and services after their next restart" };
}

const dockerDaemonPath = "/etc/docker/daemon.json";

/** Merge sane logging defaults into daemon.json without touching other keys; exported for tests. */
export function mergeDockerLoggingDefaults(content) {
  let config = {};
  try { config = JSON.parse(content || "{}"); } catch { throw new Error(`${dockerDaemonPath} contains invalid JSON; fix it by hand first`); }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error(`${dockerDaemonPath} must contain a JSON object`);
  return {
    ...config,
    "log-driver": "json-file",
    "log-opts": { ...(config["log-opts"] ?? {}), "max-size": "10m", "max-file": "3" },
    "live-restore": true,
  };
}

/** Apply log rotation + live-restore defaults and restart dockerd. */
export async function dockerLoggingDefaults(_parameters = {}, { run = fixedRun, log = null, files = { readFile, writeFile } } = {}) {
  const existing = await files.readFile(dockerDaemonPath, "utf8").catch(() => "");
  const merged = mergeDockerLoggingDefaults(existing);
  await files.writeFile(dockerDaemonPath, `${JSON.stringify(merged, null, 2)}\n`);
  log?.(`Wrote ${dockerDaemonPath}; restarting dockerd`, "stdout");
  const restart = await run("/usr/bin/systemctl", ["restart", "docker.service"], { timeout: 3 * 60_000 });
  if (!restart.ok) throw new Error(`docker restart failed: ${restart.stderr.split("\n").slice(-2).join(" ")}`);
  return { applied: true, config: { logDriver: merged["log-driver"], logOpts: merged["log-opts"], liveRestore: merged["live-restore"] }, note: "Log limits apply to containers created from now on; live-restore keeps containers up through future daemon restarts" };
}

/** @param {{ value?: number }} [parameters] */
export async function setSwappiness({ value } = {}, { run = fixedRun, log = null, files = { readFile, writeFile } } = {}) {
  if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error("Swappiness must be a whole number between 0 and 100");
  const existing = await files.readFile(sysctlDropInPath, "utf8").catch(() => "");
  await files.writeFile(sysctlDropInPath, rewriteSysctlDropIn(existing, "vm.swappiness", value));
  log?.(`Wrote vm.swappiness = ${value} to ${sysctlDropInPath}`, "stdout");
  const result = await run("/usr/sbin/sysctl", ["-w", `vm.swappiness=${value}`], { timeout: 15_000 });
  if (!result.ok) throw new Error(`sysctl failed: ${result.stderr.split("\n").slice(-2).join(" ")}`);
  return { swappiness: value, persisted: sysctlDropInPath };
}
