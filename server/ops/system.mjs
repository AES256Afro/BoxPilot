import { readFile, readlink } from "node:fs/promises";
import os from "node:os";
import { defineOperation } from "./registry.mjs";
import { inspectBoots } from "../power-loss.mjs";
import { inspectControllerFiles } from "../controller-doctor.mjs";
import { runtimeDiagnostics } from "../runtime-diagnostics.mjs";
import { hostnamePattern, timezonePattern } from "../tasks/system.mjs";
import { acceptManagedFile, inspectManagedFiles, managedFiles } from "../managed-files.mjs";

const systemctl = process.env.BOXPILOT_SYSTEMCTL_BINARY ?? "/usr/bin/systemctl";
const timedatectl = "/usr/bin/timedatectl";

/** Parse /proc/swaps: header line then `Filename Type Size Used Priority` (sizes in KiB). */
export function parseSwaps(content) {
  return String(content ?? "").split("\n").slice(1).filter(Boolean).map((line) => {
    const [filename, type, size, used, priority] = line.split(/\s+/);
    return { device: filename, type, sizeKiB: Number(size) || 0, usedKiB: Number(used) || 0, priority: Number(priority) || 0 };
  });
}

/** Pull selected `Key: value kB` fields out of /proc/meminfo. */
export function parseMeminfo(content) {
  const fields = {};
  for (const line of String(content ?? "").split("\n")) {
    const match = line.match(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s*kB/);
    if (match) fields[match[1]] = Number(match[2]);
  }
  return { memTotalKiB: fields.MemTotal ?? null, memAvailableKiB: fields.MemAvailable ?? null, swapTotalKiB: fields.SwapTotal ?? null, swapFreeKiB: fields.SwapFree ?? null };
}

async function readText(path) {
  try { return (await readFile(path, "utf8")).trim(); } catch { return null; }
}

/** A size as Docker prints it ("1.9GB", "512kB", "0B"), in bytes. Docker's units are decimal. */
export function dockerSizeBytes(text) {
  const match = /^([\d.]+)\s*([kKMGT]?)B$/.exec(String(text ?? "").trim());
  if (!match) return 0;
  const scale = { "": 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[match[2]];
  return Math.round(Number.parseFloat(match[1]) * scale);
}

/** Bytes back in Docker's words, to one decimal: 1900000000 is "1.9GB". */
export function dockerSize(bytes) {
  const [unit, scale] = /** @type {[string, number][]} */ ([["TB", 1e12], ["GB", 1e9], ["MB", 1e6], ["kB", 1e3]]).find(([, size]) => bytes >= size) ?? ["B", 1];
  return `${Number((bytes / scale).toFixed(1))}${unit}`;
}

export function systemOperations() {
  return [
    defineOperation({
      id: "system.controller.inspect", title: "Check BoxPilot installation health", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 30_000,
      description: "Checks service state, protected file metadata, release assets and free space. Reads no database, log or configuration contents.",
      run: (_parameters, { run }) => inspectControllerFiles({ run }),
    }),
    defineOperation({
      // operator (ADR-003): it reads the journal, which nobody else can. The web service asks it once
      // at start, to tell a power cut from a shutdown (2026-09-29).
      id: "system.boots.inspect", title: "Read how the previous boot ended", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 2 * 60_000,
      description: "Whether the boot before this one ended with a shutdown, from the journal: the end of that boot's log, and what this boot said as it started about files and filesystems left open. Returns the times and the lines that say so. Read-only.",
      run: async (_parameters, { run }) => {
        const bootId = (await readText("/proc/sys/kernel/random/boot_id"))?.replaceAll("-", "") ?? null;
        return inspectBoots({ run, uptimeSeconds: os.uptime(), bootId });
      },
    }),
    defineOperation({
      id: "system.runtime.inspect", title: "Check the resource use of BoxPilot's admin service", risk: "low", readOnly: true, timeoutMs: 10_000,
      description: "Reads the admin service's memory, CPU and Linux pressure counters. Starts no disk scans or child processes.",
      // And where BoxPilot's own drained restart stands (self-restart.mjs): the health check raises
      // "BoxPilot needs a restart" from one that gave up or failed (sweep 5).
      run: async (_parameters, /** @type {{ selfRestart?: { status?: () => unknown } }} */ { selfRestart } = {}) => ({ ...await runtimeDiagnostics.inspect(), selfRestart: selfRestart?.status?.() ?? null }),
    }),
    defineOperation({
      id: "system.web.lan.set", title: "Reach BoxPilot on your local network", risk: "medium", timeoutMs: 2 * 60_000, minimumRole: "owner", restartsService: true,
      description: "Serves the BoxPilot control panel on this server's network address, not only over Tailscale, so a device on your LAN can reach it. The Tailscale path keeps working. Anyone on your network can then reach the sign-in page, and over plain HTTP the password crosses the LAN unencrypted, so set up HTTPS on the LAN as well and turn this on only on a network you trust. BoxPilot restarts a few seconds after this runs.",
      parameters: { fields: { enabled: { type: "boolean" } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("web.bind.set", { scope: parameters.enabled ? "lan" : "loopback" }, { timeoutMs: 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "system.web.tls.provision", title: "Set up HTTPS on your local network", risk: "medium", timeoutMs: 3 * 60_000, minimumRole: "owner", restartsService: true,
      description: "Creates a BoxPilot certificate authority on this server (once) and issues a certificate for the names and address you reach it by, then serves the control panel over HTTPS on the LAN. Install the certificate on your devices from the download it gives you, and the browser trusts the sign-in page with no warning and the password is encrypted on your network. The plain and Tailscale paths keep working. BoxPilot restarts a few seconds after this runs.",
      parameters: { fields: {
        names: { type: "array", validate: (value) => (Array.isArray(value) && value.length >= 1 && value.length <= 16 && value.every((name) => typeof name === "string" && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(name)) ? null : "must be 1 to 16 valid host names") },
        ipAddresses: { type: "array", optional: true, validate: (value) => (Array.isArray(value) && value.length <= 8 && value.every((address) => typeof address === "string" && /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(address)) ? null : "must be up to 8 IPv4 addresses") },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("web.tls.provision", { names: parameters.names, ipAddresses: parameters.ipAddresses ?? [] }, { timeoutMs: 2 * 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // Up to two and a half minutes of getting the drives ready (rebootPreparationBudgetMs), then
      // the few seconds of scheduling; the budgets leave room for both and for the runner itself.
      id: "system.reboot", title: "Restart the server", risk: "high", timeoutMs: 5 * 60_000, restartsService: true,
      description: "Stops Docker if its apps use a drive BoxPilot mounted, unmounts those drives and says in the log which let go cleanly and what held on to any that did not, then restarts the server a few seconds later. Running VMs and containers stop; their restart policies bring the apps back, and BoxPilot comes back when the host does.",
      parameters: { fields: { delaySeconds: { type: "number", optional: true, validate: (value) => (Number.isInteger(value) && value >= 2 && value <= 300 ? null : "must be a whole number of seconds between 2 and 300") } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("system.reboot", { delaySeconds: parameters.delaySeconds ?? 5 }, { timeoutMs: 4 * 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // M63: beside Restart, for a move, a long absence or work inside the case. Same preparation,
      // same budgets; the difference is that nothing brings the server back without a person.
      id: "system.poweroff", title: "Power off the server", risk: "high", timeoutMs: 5 * 60_000, restartsService: true,
      confirm: () => "power off",
      description: "Stops Docker if its apps use a drive BoxPilot mounted, unmounts those drives and says in the log which let go cleanly, puts each spinning disk under them to sleep so the power does not go while it spins, then powers the server off a few seconds later. If a drive will not unmount, the server stays on and the job names what holds it, unless evenIfInUse is set. Every app, VM and share stops, and BoxPilot with them. Nothing starts the server again until someone presses its power button, or Wake-on-LAN or the board's power-on setting does.",
      parameters: { fields: {
        delaySeconds: { type: "number", optional: true, validate: (value) => (Number.isInteger(value) && value >= 2 && value <= 300 ? null : "must be a whole number of seconds between 2 and 300") },
        evenIfInUse: { type: "boolean", optional: true },
      } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("system.poweroff", { delaySeconds: parameters.delaySeconds ?? 5, evenIfInUse: parameters.evenIfInUse === true }, { timeoutMs: 4 * 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // Operator (ADR-003): it reads as root which programs have files open on each drive, and
      // which machines are connected to its shares, which nobody else can see.
      id: "system.poweroff.inspect", title: "Check the server before powering it off", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 2 * 60_000,
      description: "For each drive BoxPilot manages: the apps a power-off stops first because they use it, the machines connected to its shares, any other program with a file open on it (which would keep it from unmounting), its disk's last health reading, and whether the power-off puts that disk to sleep or the kernel stops it. Read-only; nothing is stopped or unmounted.",
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("system.poweroff-check", {}, { timeoutMs: 90_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // M59, the reboot night: set once as a schedule at a quiet hour. It never runs beside another
      // job (restartsService), and on a night no update asks for a restart it does nothing. Medium
      // and the owner's alone: an operator approves medium jobs, and this can restart the server.
      id: "system.reboot.when-needed", title: "Restart the server if an update needs it", risk: "medium", minimumRole: "owner", timeoutMs: 5 * 60_000, restartsService: true,
      description: "Restarts the server only when an installed update asks for it (a new kernel, for instance), exactly as Restart the server does: the drives let go first, and the apps come back by their restart policies. On a night nothing asks for one, the server is left running. BoxPilot notes which apps were running, and after the restart says whether each came back.",
      parameters: { fields: { delaySeconds: { type: "number", optional: true, validate: (value) => (Number.isInteger(value) && value >= 2 && value <= 300 ? null : "must be a whole number of seconds between 2 and 300") } } },
      run: async (parameters, { runUnit, jobLog, apps, progress }) => {
        // Read before the restart, so the report after it compares like with like.
        const running = await apps.inspect({}).then(({ applications }) => applications.filter((app) => app.installed && app.container?.running).map((app) => app.id), () => null);
        const result = await runUnit.runTask("system.reboot", { delaySeconds: parameters.delaySeconds ?? 30, onlyIfRequired: true }, { timeoutMs: 4 * 60_000, logPath: jobLog?.path ?? null });
        if (!result?.scheduled) {
          progress?.("No installed update asks for a restart, so the server was left running.", "stdout");
          return { rebooting: false };
        }
        return { rebooting: true, inSeconds: result.inSeconds ?? null, packages: Array.isArray(result.packages) ? result.packages : [], running };
      },
    }),
    defineOperation({
      id: "system.settings.inspect", title: "Read system settings", risk: "low", readOnly: true, timeoutMs: 60_000,
      description: "Hostname, time zone, memory and swap, swappiness, and the fstrim timer state.",
      run: async (_parameters, { run }) => {
        const [staticHostname, liveHostname, swappiness, swaps, meminfo] = await Promise.all([
          readText("/etc/hostname"), readText("/proc/sys/kernel/hostname"), readText("/proc/sys/vm/swappiness"), readText("/proc/swaps"), readText("/proc/meminfo"),
        ]);
        let timezone = null;
        try { timezone = (await readlink("/etc/localtime")).replace(/^.*zoneinfo\//, ""); } catch { timezone = null; }
        const show = await run(systemctl, ["show", "fstrim.timer", "--property=ActiveState,UnitFileState,NextElapseUSecRealtime"], { timeout: 15_000 });
        const timer = Object.fromEntries(show.stdout.split("\n").map((line) => line.split("=", 2)).filter((pair) => pair.length === 2));
        const zones = await run(timedatectl, ["list-timezones"], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
        const localeDefault = await readText("/etc/default/locale");
        const locales = await run("/usr/bin/locale", ["-a"], { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 });
        return {
          hostname: { static: staticHostname, live: liveHostname },
          timezone,
          timezones: zones.ok ? zones.stdout.split("\n").filter((zone) => timezonePattern.test(zone)) : [],
          locale: localeDefault?.match(/^LANG="?([^"\n]+)"?/m)?.[1] ?? null,
          locales: locales.ok ? locales.stdout.split("\n").map((line) => line.trim()).filter(Boolean) : [],
          swappiness: swappiness === null ? null : Number(swappiness),
          swap: parseSwaps(swaps),
          memory: parseMeminfo(meminfo),
          fstrim: { active: timer.ActiveState ?? null, enabled: timer.UnitFileState ?? null, nextRun: timer.NextElapseUSecRealtime || null },
        };
      },
    }),
    defineOperation({
      id: "system.locale.set", title: "Change the system language", risk: "medium", timeoutMs: 105_000,
      description: "Sets LANG to an already-generated locale with update-locale. New sessions and restarted services pick it up.",
      parameters: { fields: { locale: { type: "string", maxLength: 32, pattern: /^[A-Za-z][A-Za-z0-9_.@-]{1,31}$/ } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("system.locale", { locale: parameters.locale }, { timeoutMs: 45_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "system.hostname.set", title: "Rename this server", risk: "medium", timeoutMs: 2 * 60_000,
      description: "Sets the hostname with hostnamectl and updates the 127.0.1.1 entry in /etc/hosts.",
      parameters: { fields: { hostname: { type: "string", maxLength: 253, pattern: hostnamePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("system.hostname", { hostname: parameters.hostname }, { timeoutMs: 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "system.timezone.set", title: "Change the time zone", risk: "medium", timeoutMs: 2 * 60_000,
      description: "Sets the system time zone with timedatectl. Timestamps in logs and schedules follow it.",
      parameters: { fields: { timezone: { type: "string", maxLength: 64, pattern: timezonePattern } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("system.timezone", { timezone: parameters.timezone }, { timeoutMs: 60_000, logPath: jobLog?.path ?? null }),
    }),
    // ADR-003: the helper reads files under /etc that a viewer cannot (the SSH drop-in, fail2ban's jail).
    defineOperation({
      id: "managed-files.inspect", title: "Check the files BoxPilot writes", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 30_000,
      description: "Compares each configuration file BoxPilot writes whole with what it last wrote, and says which were changed or removed outside BoxPilot. Nothing is changed.",
      parameters: { fields: {} },
      run: () => inspectManagedFiles(),
    }),
    defineOperation({
      id: "managed-files.accept", title: "Keep a file changed outside BoxPilot", risk: "low", minimumRole: "operator", timeoutMs: 30_000,
      description: "Takes a file BoxPilot writes, as it is now, as BoxPilot's own, so Repair stops reporting the change. Nothing on the server changes.",
      parameters: { fields: { path: { type: "string", enum: managedFiles.map((file) => file.path) } } },
      run: (parameters) => acceptManagedFile(parameters.path),
    }),
    defineOperation({
      id: "system.swappiness.set", title: "Set how readily memory moves to swap", risk: "medium", timeoutMs: 2 * 60_000,
      description: "Sets how readily Ubuntu moves memory to swap, from 0 (only when it must) to 100 (freely). It applies now and stays after a restart.",
      parameters: { fields: { value: { type: "number", validate: (value) => (Number.isInteger(value) && value >= 0 && value <= 100 ? null : "must be a whole number between 0 and 100") } } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("system.swappiness", { value: parameters.value }, { timeoutMs: 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "docker.disk.inspect", title: "Read Docker disk use", risk: "low", readOnly: true, timeoutMs: 60_000,
      description: "docker system df plus the daemon's logging configuration from /etc/docker/daemon.json.",
      run: async (_parameters, { run }) => {
        const docker = process.env.BOXPILOT_DOCKER_BINARY ?? "/usr/bin/docker";
        const result = await run(docker, ["system", "df", "--format", "json"], { timeout: 45_000, maxBuffer: 2 * 1024 * 1024 });
        let logging = { configured: false, logDriver: null, maxSize: null, liveRestore: false };
        try {
          const daemon = JSON.parse(await readFile("/etc/docker/daemon.json", "utf8"));
          logging = { configured: Boolean(daemon["log-opts"]?.["max-size"]), logDriver: daemon["log-driver"] ?? null, maxSize: daemon["log-opts"]?.["max-size"] ?? null, liveRestore: Boolean(daemon["live-restore"]) };
        } catch { /* no daemon.json means docker defaults: unbounded json-file logs */ }
        if (!result.ok) return { available: false, rows: [], logging };
        const rows = result.stdout.split("\n").filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean)
          .map((entry) => ({ type: entry.Type, total: entry.TotalCount ?? entry.Total ?? null, active: entry.Active ?? null, size: entry.Size ?? null, reclaimable: entry.Reclaimable ?? null }));
        return { available: true, rows, logging };
      },
    }),
    defineOperation({
      id: "docker.logging.set", title: "Apply Docker log rotation defaults", risk: "medium", timeoutMs: 5 * 60_000,
      description: "Sets the daemon's default log limit to 3 files of 10 MB, applying to containers created from now on rather than existing ones, and turns on live-restore, then restarts dockerd. Running containers restart briefly this one time; with live-restore on, future daemon restarts leave them running.",
      run: (_parameters, { runUnit, jobLog }) => runUnit.runTask("docker.logging", {}, { timeoutMs: 4 * 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "docker.prune", title: "Clean up Docker disk space", risk: "medium", timeoutMs: 15 * 60_000,
      description: "Removes dangling images, the build cache, and networks no container uses. Containers are never removed, stopped ones included: an app you stopped keeps its container and starts again as it was. Volumes and images in use are kept.",
      // This was `docker system prune`, which also removes every stopped container. Run nightly, it
      // deleted the container of each app the owner had stopped on purpose, so "Stopped" became "no
      // container" by morning: six apps on the owner's server, then four more the next night. Each
      // part is now pruned on its own, and containers are not one of them.
      run: async (_parameters, { run, progress }) => {
        const docker = process.env.BOXPILOT_DOCKER_BINARY ?? "/usr/bin/docker";
        const parts = [["image", "prune", "--force"], ["builder", "prune", "--force"], ["network", "prune", "--force"]];
        let bytes = 0;
        for (const args of parts) {
          progress?.(`$ docker ${args.join(" ")}`, "stdout");
          const result = await run(docker, args, { timeout: 10 * 60_000, maxBuffer: 8 * 1024 * 1024, onLine: progress ?? undefined });
          if (!result.ok) throw new Error(`docker ${args.slice(0, 2).join(" ")} failed: ${result.stderr.split("\n").slice(-2).join(" ")}`);
          bytes += dockerSizeBytes(result.stdout.match(/Total(?: reclaimed space)?:\s*(\S+)/m)?.[1]);
        }
        return { pruned: true, reclaimed: dockerSize(bytes) };
      },
    }),
  ];
}
