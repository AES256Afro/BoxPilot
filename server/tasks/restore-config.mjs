import { chmod, copyFile, lstat, mkdir, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fixedRun } from "../exec.mjs";
import { writeFileDurably } from "../durable-file.mjs";

/**
 * Putting a restored server's network and firewall settings back (M64, finishing M6.4): what a
 * snapshot restore staged for review under `<snapshots>/restored/<name>/system`, applied the way
 * `netplan try` does it, as root.
 *
 * A wrong network or firewall write takes the box off the network the owner is using to fix it, so
 * nothing here is final until the owner says so from the browser. Before anything is written, the
 * current files are saved and a revert is scheduled with systemd-run, outside this task and outside
 * the web process: if "Keep" does not arrive within `graceSeconds` (because the page can no longer
 * reach the server), the old files go back and the network and firewall are applied again. If the
 * apply itself fails, or the server has no default route afterwards, the revert runs at once. A
 * restart inside that time takes systemd's timer with it, so the helper asks at each start whether
 * settings are still waiting (restoreConfigRevertStale).
 */

const configRollbackRoot = "/var/lib/boxpilot-managed/config-rollback";
const snapshotRoot = process.env.BOXPILOT_MACHINE_SNAPSHOT_ROOT ?? "/var/lib/boxpilot-managed/machine-snapshots";
const revertUnit = "boxpilot-config-revert";
const graceSeconds = 180;
const reviewNamePattern = /^\d{8}T\d{6}Z$/;
const netplanName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\.ya?ml$/;
const ufwNames = ["user.rules", "user6.rules", "ufw.conf"];
const fileLimit = 64 * 1024;
const binaries = { netplan: "/usr/sbin/netplan", ufw: "/usr/sbin/ufw", systemdRun: "/usr/bin/systemd-run", systemctl: "/usr/bin/systemctl", ip: "/usr/bin/ip", sh: "/bin/sh" };
// netplan and ufw are read at boot: a file cut short by a power cut there is a server off the network.
const defaultFiles = { chmod, copyFile, lstat, mkdir, readFile, readdir, rm, writeFile: (file, data, options) => writeFileDurably(file, data, options) };
const defaultPaths = { snapshotRoot, rollbackRoot: configRollbackRoot, netplan: "/etc/netplan", ufw: "/etc/ufw" };

/** The staged files of one area, each a plain small text file reached through no link. */
async function stagedFiles(files, folder, accept) {
  const info = await files.lstat(folder).catch(() => null);
  if (!info) return [];
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${folder} is not a plain folder, so nothing was applied`);
  const found = [];
  for (const name of (await files.readdir(folder)).sort()) {
    if (!accept(name)) throw new Error(`${path.join(folder, name)} is not a file a restore stages here, so nothing was applied`);
    const full = path.join(folder, name);
    const entry = await files.lstat(full);
    if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`${full} is not a plain file, so nothing was applied`);
    if (entry.size > fileLimit) throw new Error(`${full} is larger than a settings file is, so nothing was applied`);
    const text = await files.readFile(full, "utf8");
    if (text.includes("\u0000")) throw new Error(`${full} is not text, so nothing was applied`);
    found.push({ name, full, text });
  }
  return found;
}

/** Whether ufw.conf turns the firewall on, as ufw reads it: any letter case, with or without quotes. */
const saysEnabled = (text) => /^ENABLED=["']*yes["']*\s*$/im.test(text);

/** The shell script systemd runs to put the old settings back. Every path in it is fixed or checked. */
function revertScript(rollback, { network, firewall }, paths) {
  const lines = ["#!/bin/sh", "# Written by BoxPilot (M64): puts back the settings from before a restore's were applied.", "set -u", `R='${rollback}'`];
  if (network) lines.push(
    `rm -f '${paths.netplan}'/*.yaml '${paths.netplan}'/*.yml`,
    `for f in "$R"/netplan/*; do [ -f "$f" ] && cp -p "$f" '${paths.netplan}/'; done`,
    `${binaries.netplan} apply`,
  );
  if (firewall) lines.push(
    `for f in ${ufwNames.join(" ")}; do [ -f "$R/ufw/$f" ] && cp -p "$R/ufw/$f" '${paths.ufw}'/"$f"; done`,
    `if grep -qiE "^ENABLED=[\\"']*yes[\\"']*[[:space:]]*$" '${paths.ufw}/ufw.conf'; then ${binaries.ufw} --force enable && ${binaries.ufw} reload; elif [ -s '${paths.ufw}/ufw.conf' ]; then ${binaries.ufw} disable; fi`,
  );
  lines.push(`echo reverted > "$R/outcome"`, `rm -f '${path.join(paths.rollbackRoot, "pending.json")}'`, "");
  return lines.join("\n");
}

/**
 * @param {{ name?: unknown, network?: unknown, firewall?: unknown }} parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, files?: typeof defaultFiles, paths?: typeof defaultPaths, now?: () => Date, settle?: () => Promise<void> }} [dependencies]
 */
export async function restoreConfigApply({ name, network, firewall } = {}, { run = fixedRun, log = null, files = defaultFiles, paths = defaultPaths, now = () => new Date(), settle = () => new Promise((resolve) => { setTimeout(resolve, 5000); }) } = {}) {
  if (typeof name !== "string" || !reviewNamePattern.test(name)) throw new Error("That is not a restore review");
  if (network !== true && firewall !== true) throw new Error("Choose the network settings, the firewall rules, or both");
  const timer = await run(binaries.systemctl, ["is-active", `${revertUnit}.timer`], { timeout: 15_000 });
  if (timer.stdout?.trim() === "active") throw new Error("Settings applied earlier are still waiting to be kept or put back. Keep them, or wait for them to be put back, first");

  const system = path.join(paths.snapshotRoot, "restored", name, "system");
  const newNetplan = network ? await stagedFiles(files, path.join(system, "netplan"), (file) => netplanName.test(file)) : [];
  const newUfw = firewall ? await stagedFiles(files, path.join(system, "ufw"), (file) => ufwNames.includes(file)) : [];
  if (network && !newNetplan.length) throw new Error("This restore staged no network settings");
  if (firewall && !newUfw.length) throw new Error("This restore staged no firewall rules");
  for (const rules of newUfw.filter((file) => file.name.endsWith(".rules"))) {
    if (!/^\*filter$/m.test(rules.text) || !/^COMMIT$/m.test(rules.text)) throw new Error(`${rules.full} is not a firewall rules file ufw wrote, so nothing was applied`);
  }

  const stamp = now().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const rollback = path.join(paths.rollbackRoot, stamp);
  await files.mkdir(rollback, { recursive: true, mode: 0o700 });
  // netplan reads the folder it is given as /etc/netplan: the staged files are generated into a
  // scratch root first, so one netplan refuses is refused before anything live changes.
  if (network) {
    const scratch = path.join(rollback, "check");
    await files.mkdir(path.join(scratch, "etc", "netplan"), { recursive: true, mode: 0o700 });
    for (const file of newNetplan) await files.writeFile(path.join(scratch, "etc", "netplan", file.name), file.text, { mode: 0o600 });
    const checked = await run(binaries.netplan, ["generate", "--root-dir", scratch], { timeout: 60_000 });
    await files.rm(scratch, { recursive: true, force: true });
    if (!checked.ok) {
      await files.rm(rollback, { recursive: true, force: true });
      throw new Error(`netplan refuses the restored settings, so nothing was applied: ${checked.stderr || "netplan generate failed"}`);
    }
    await files.mkdir(path.join(rollback, "netplan"), { mode: 0o700 });
    for (const current of (await files.readdir(paths.netplan).catch(() => [])).filter((file) => /\.ya?ml$/.test(file))) {
      await files.copyFile(path.join(paths.netplan, current), path.join(rollback, "netplan", current));
    }
  }
  if (firewall) {
    await files.mkdir(path.join(rollback, "ufw"), { mode: 0o700 });
    for (const current of ufwNames) await files.copyFile(path.join(paths.ufw, current), path.join(rollback, "ufw", current)).catch(() => {});
  }
  const script = path.join(rollback, "revert.sh");
  await files.writeFile(script, revertScript(rollback, { network, firewall: firewall === true }, paths), { mode: 0o700 });

  const revertAt = new Date(now().getTime() + graceSeconds * 1000).toISOString();
  const scheduled = await run(binaries.systemdRun, ["--quiet", "--on-active", String(graceSeconds), "--unit", revertUnit, binaries.sh, script], { timeout: 30_000 });
  if (!scheduled.ok) {
    await files.rm(rollback, { recursive: true, force: true });
    throw new Error(`The way back could not be scheduled, so nothing was applied: ${scheduled.stderr || "systemd-run failed"}`);
  }
  await files.writeFile(path.join(paths.rollbackRoot, "pending.json"), `${JSON.stringify({ name, stamp, network: network === true, firewall: firewall === true, revertAt })}\n`, { mode: 0o644 });
  log?.(`Saved the current settings in ${rollback}; they come back by themselves at ${revertAt} unless kept`, "stdout");

  const revertNow = async (why) => {
    await run(binaries.systemctl, ["stop", `${revertUnit}.timer`], { timeout: 15_000 });
    const back = await run(binaries.sh, [script], { timeout: 120_000 });
    throw new Error(`${why}. The settings from before were put back${back.ok ? "" : `, though putting them back reported: ${back.stderr || "an error"}`}`);
  };
  if (network) {
    for (const current of (await files.readdir(paths.netplan).catch(() => [])).filter((file) => /\.ya?ml$/.test(file))) await files.rm(path.join(paths.netplan, current), { force: true });
    for (const file of newNetplan) await files.writeFile(path.join(paths.netplan, file.name), file.text, { mode: 0o600 });
    const applied = await run(binaries.netplan, ["apply"], { timeout: 120_000 });
    if (!applied.ok) await revertNow(`netplan apply failed: ${applied.stderr || "no output"}`);
    await settle();
    const route = await run(binaries.ip, ["-j", "route", "show", "default"], { timeout: 15_000 });
    let routes = [];
    try { routes = JSON.parse(route.stdout || "[]"); } catch { routes = []; }
    if (!route.ok || !Array.isArray(routes) || !routes.length) await revertNow("With the restored network settings this server has no default route");
  }
  if (firewall) {
    for (const file of newUfw) await files.writeFile(path.join(paths.ufw, file.name), file.text, { mode: 0o640 });
    // What ufw.conf says now: the restored one, or this server's own when the restore holds none.
    const settings = await files.readFile(path.join(paths.ufw, "ufw.conf"), "utf8").catch(() => null);
    if (settings === null) await revertNow(`${path.join(paths.ufw, "ufw.conf")} could not be read, so it is not known whether the firewall should be on`);
    const enabled = saysEnabled(settings ?? "");
    // `enable` loads nothing into a firewall that is already up ("Firewall already started"), and
    // `reload` does nothing to one that is off: the rules on disk are only live after both.
    for (const args of enabled ? [["--force", "enable"], ["reload"]] : [["disable"]]) {
      const applied = await run(binaries.ufw, args, { timeout: 60_000 });
      if (!applied.ok) await revertNow(`ufw refused the restored rules: ${applied.stderr || "no output"}`);
    }
  }
  log?.(`Applied ${[network ? "the network settings" : null, firewall ? "the firewall rules" : null].filter(Boolean).join(" and ")} from the restore of ${name}`, "stdout");
  return { applied: true, name, network: network === true, firewall: firewall === true, revertAt, rollback: stamp };
}

/**
 * Keep settings applied by restoreConfigApply: stop the revert before it runs.
 * @param {Record<string, unknown>} _parameters
 * @param {{ run?: typeof fixedRun, files?: typeof defaultFiles, paths?: typeof defaultPaths }} [dependencies]
 */
export async function restoreConfigKeep(_parameters = {}, { run = fixedRun, files = defaultFiles, paths = defaultPaths } = {}) {
  const pending = await readPending(files, paths);
  if (!pending) throw new Error("No applied settings are waiting to be kept");
  const timer = await run(binaries.systemctl, ["is-active", `${revertUnit}.timer`], { timeout: 15_000 });
  if (timer.stdout?.trim() !== "active") throw new Error("Too late: the settings from before are already being put back");
  const stopped = await run(binaries.systemctl, ["stop", `${revertUnit}.timer`], { timeout: 15_000 });
  if (!stopped.ok) throw new Error(`The way back could not be stopped, so the old settings will still come back: ${stopped.stderr || "systemctl failed"}`);
  await files.writeFile(path.join(paths.rollbackRoot, pending.stamp, "outcome"), "kept\n", { mode: 0o600 }).catch(() => {});
  await files.rm(path.join(paths.rollbackRoot, "pending.json"), { force: true });
  return { kept: true, name: pending.name, network: pending.network, firewall: pending.firewall };
}

/** The helper starts within a minute or two of the server: later than this, it is not the restart that took the timer. */
const justStartedSeconds = 15 * 60;

/** Whether the applied settings were edited after their time to be kept ran out: somebody has been using them. */
async function editedSince(pending, files, paths) {
  const watched = [
    ...(pending.network ? (await files.readdir(paths.netplan).catch(() => [])).filter((file) => /\.ya?ml$/.test(file)).map((file) => path.join(paths.netplan, file)) : []),
    ...(pending.firewall ? ufwNames.map((file) => path.join(paths.ufw, file)) : []),
  ];
  for (const file of watched) if (((await files.lstat(file).catch(() => null))?.mtimeMs ?? 0) > Date.parse(pending.revertAt)) return true;
  return false;
}

/**
 * Put back settings nobody kept whose timer is gone: a restart inside the three minutes, an owner's
 * power cycle to get back in most of all, left the untested ones for good (audit 2026-12-23).
 *
 * Only right after that restart. A server that went through one before this was fixed still has the
 * waiting note, and has run on those settings since: they are the ones to keep, and the note goes.
 * @param {Record<string, unknown>} _parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, files?: typeof defaultFiles, paths?: typeof defaultPaths, uptime?: () => number }} [dependencies]
 */
export async function restoreConfigRevertStale(_parameters = {}, { run = fixedRun, log = null, files = defaultFiles, paths = defaultPaths, uptime = os.uptime } = {}) {
  const pending = await readPending(files, paths);
  if (!pending) return { reverted: false };
  for (const kind of ["timer", "service"]) {
    const unit = await run(binaries.systemctl, ["is-active", `${revertUnit}.${kind}`], { timeout: 15_000 });
    if (["active", "activating"].includes(unit.stdout?.trim() ?? "")) return { reverted: false };
  }
  if (uptime() > justStartedSeconds || await editedSince(pending, files, paths)) {
    await files.writeFile(path.join(paths.rollbackRoot, pending.stamp, "outcome"), "in use\n", { mode: 0o600 }).catch(() => {});
    await files.rm(path.join(paths.rollbackRoot, "pending.json"), { force: true });
    log?.(`Settings from the restore of ${pending.name} were never kept or put back, and this server has been running on them since: they stay`, "stdout");
    return { reverted: false };
  }
  log?.(`Settings from the restore of ${pending.name} were applied and never kept, and the server restarted since: putting back the ones from before`, "stdout");
  const back = await run(binaries.sh, [path.join(paths.rollbackRoot, pending.stamp, "revert.sh")], { timeout: 120_000 });
  if (!back.ok) throw new Error(`The settings from before a restore could not be put back: ${back.stderr || "an error"}`);
  return { reverted: true, name: pending.name };
}

/**
 * Applied settings waiting to be kept, as the Restore tab shows them: null when there are none.
 * @param {typeof defaultFiles} [files]
 * @param {typeof defaultPaths} [paths]
 */
export async function readPending(files = defaultFiles, paths = defaultPaths) {
  let value;
  try { value = JSON.parse(await files.readFile(path.join(paths.rollbackRoot, "pending.json"), "utf8")); } catch { return null; }
  if (!value || typeof value !== "object" || !reviewNamePattern.test(String(value.name)) || !reviewNamePattern.test(String(value.stamp)) || !Number.isFinite(Date.parse(value.revertAt))) return null;
  return { name: value.name, stamp: value.stamp, network: value.network === true, firewall: value.firewall === true, revertAt: new Date(Date.parse(value.revertAt)).toISOString() };
}
