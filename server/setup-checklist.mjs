/**
 * "Set up your server" checklist for the Overview: which of the essentials are in place,
 * derived from evidence BoxPilot already has. Pure function + a gatherer; the dashboard
 * renders it with a link per item.
 *
 * Each item is done, not done, or unknown. Unknown matters: every source here can fail — the
 * helper restarts, a probe times out — and a failed read used to render as "not set up", telling
 * an owner whose firewall is on and configured to go and turn on their firewall. Unknown items
 * are left out of the "N of M essentials" count rather than counted against the owner.
 */

import { gatherDriveChecks } from "./drive-checks.mjs";

const dnsApps = ["pi-hole", "adguard-home", "technitium-dns"];

const joined = (items) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);
/** "the USB drive at /mnt/media" / "the USB drives at /mnt/media and /mnt/backup". */
const usbDrivesAt = (disks) => {
  const targets = disks.flatMap((disk) => disk.targets);
  return `the USB drive${targets.length === 1 ? "" : "s"} at ${joined(targets)}`;
};

/**
 * "This server can check its drives" (M26.3). Not done while smartctl or fsck.exfat is missing;
 * unknown while a USB drive BoxPilot mounts has no current SMART reading; done otherwise. An
 * enclosure that passes no SMART through is said plainly and does not hold the item open.
 */
function driveChecksItem(driveChecks) {
  const item = { id: "drive-checks", title: "This server can check its drives", view: "repairs", optional: false };
  if (!driveChecks) return { ...item, known: false, done: false, detail: "BoxPilot could not look for smartctl and fsck.exfat." };
  const { missingPackages, disksKnown, disks } = driveChecks;
  if (missingPackages.length) {
    const detail = missingPackages.length === 2
      ? "Install smartmontools and exfatprogs: smartctl reads each disk's SMART health, and fsck.exfat checks an exFAT drive after it drops off, before anything writes to it again. Neither changes anything on a drive."
      : missingPackages[0] === "exfatprogs"
        ? "fsck.exfat is not installed, so an exFAT drive cannot be checked after it drops off. Installing exfatprogs adds it and changes nothing on the drives."
        : "smartctl is not installed, so no disk's SMART health is read. Installing smartmontools adds it and reads every disk straight away.";
    return { ...item, known: true, done: false, detail };
  }
  const unread = disks.filter((disk) => disk.smart === "unread");
  if (!disksKnown || unread.length) {
    return { ...item, known: false, done: false, detail: disksKnown ? `The last disk-health scan has no reading for ${usbDrivesAt(unread)} yet. It runs every six hours.` : "BoxPilot could not list the drives it mounts." };
  }
  const answering = disks.filter((disk) => disk.smart === "answers" || disk.smart === "answers-through-bridge");
  const throughBridge = disks.filter((disk) => disk.smart === "answers-through-bridge");
  const limited = disks.filter((disk) => disk.smart === "bridge-unsupported");
  const sentences = ["smartctl reads each disk's SMART health and fsck.exfat can check an exFAT drive."];
  const bridges = throughBridge.length === 1 ? "its USB bridge" : "their USB bridges";
  if (answering.length) sentences.push(`SMART reaches ${usbDrivesAt(answering)}${throughBridge.length === answering.length ? `, through ${bridges}` : throughBridge.length ? ` (${joined(throughBridge.flatMap((disk) => disk.targets))} through ${bridges})` : ""}.`);
  if (limited.length) sentences.push(`The USB enclosure${limited.length === 1 ? "" : "s"} holding ${joined(limited.flatMap((disk) => disk.targets))} ${limited.length === 1 ? "does" : "do"} not pass SMART through, so ${limited.length === 1 ? "that disk's" : "those disks'"} health cannot be read from this server. That is a limit of the enclosure; a different one, or connecting the disk directly, would report it.`);
  return { ...item, known: true, done: true, detail: sentences.join(" ") };
}

/**
 * "Protect this server in ten minutes" (M61): the steps after which losing the server costs a day,
 * not the data. Each is an item of the list as well, in the group "protect", so the Setup page can
 * walk them in order and Home can say them as one row.
 */
const protectSteps = Object.freeze(["backups", "first-backup", "restore-drill", "notifications", "recovery-kit"]);

/** Whether a rehearsed restore of any app ever came back verified, from the stored verdicts. */
function anyVerified(verifications) {
  return Object.values(verifications && typeof verifications === "object" ? verifications : {})
    .some((entry) => entry?.verified === true || (Array.isArray(entry?.history) && entry.history.some((past) => past?.verified === true)));
}

/** @param {Record<string, any>} evidence partial evidence; a source that is `null` makes its item unknown */
export function buildChecklist(evidence = {}) {
  const { firewall = null, firewallProfile = null, installedApps = [], notifications = null, unattended = null, backupDestination = null, cloudDestination = null, backupSync = null, samba = null, nfs = null, ups = null, tailscale = null, driveChecks = null, protection = null, verifications = null, recoveryKit = null, account = null } = evidence;
  const protectable = Array.isArray(protection?.apps) ? protection.apps.filter((app) => app?.protectable !== false) : [];
  const backedUp = protectable.filter((app) => Number(app.backups) > 0 || app.newestAt);
  const protectionKnown = protection !== null && protection?.available !== false;
  const rehearsed = anyVerified(verifications);
  const newestBackedUp = [...backedUp].sort((a, b) => String(b.newestAt ?? "").localeCompare(String(a.newestAt ?? "")))[0] ?? null;
  const items = [
    {
      id: "tailscale", title: "Reach BoxPilot from anywhere", view: "network", optional: false,
      known: tailscale !== null, done: Boolean(tailscale?.connected),
      detail: tailscale?.connected ? `Connected to your tailnet${tailscale.dnsName ? ` as ${tailscale.dnsName}` : ""}.` : "Join a Tailscale network so this page, your apps, and shares work from your phone and laptop away from home, with nothing opened on your router.",
    },
    {
      id: "firewall", title: "Turn on the firewall with a profile", view: "firewall", optional: false,
      known: firewall !== null, done: Boolean(firewall?.enabled && firewallProfile?.id),
      detail: firewall?.enabled && firewallProfile?.id
        ? `Profile ${firewallProfile.id} applied${firewallProfile.appliedAt ? ` on ${new Date(firewallProfile.appliedAt).toLocaleDateString()}` : ""}${firewallProfile.editedAt ? ", with rules edited since" : ""}.`
        : firewall?.enabled ? "The firewall is on; apply a profile so the defaults and protected ports are handled for you." : "Block everything you did not ask for. SSH, Tailscale, and BoxPilot always stay reachable.",
    },
    {
      id: "updates", title: "Install security updates automatically", view: "updates", optional: false,
      known: unattended !== null, done: Boolean(unattended?.enabled),
      detail: unattended?.enabled ? "Security upgrades install nightly." : "One switch on the Updates page keeps the operating system patched without you.",
    },
    {
      id: "notifications", group: "protect", title: "Get alerts on your phone", view: "settings", optional: false,
      known: notifications !== null, done: Boolean(notifications?.configured),
      // "Install ntfy" is the wrong instruction for an owner who already has: the missing half is
      // connecting BoxPilot to it, and the old copy sent them back to the catalog to reinstall.
      detail: notifications?.configured ? `Alerts go to ${notifications.kind}.`
        : installedApps.includes("ntfy") ? "ntfy is already running on this server; connect BoxPilot to it under Settings, Notifications, and alerts about failed jobs, full disks, SMART warnings, and power cuts start flowing."
        : installedApps.includes("gotify") ? "Gotify is already running on this server; connect BoxPilot to it under Settings, Notifications, and alerts about failed jobs, full disks, SMART warnings, and power cuts start flowing."
        : "Install ntfy or Gotify from the catalog (or use any webhook) and BoxPilot tells you about failed jobs, full disks, SMART warnings, and power cuts.",
    },
    {
      id: "backups", group: "protect", title: "Keep a copy of your backups off this box", view: "backups", optional: false,
      // A destination that has never mirrored is not a copy: this item is only done once something
      // has actually been written somewhere else. The dashboard said "never mirrored off-box" in
      // its own warnings while this line showed a green tick for the same server.
      known: true,
      done: Boolean(cloudDestination?.lastSync || backupDestination?.lastSync || backupSync?.lastSync),
      detail: cloudDestination?.lastSync ? `Last mirrored to ${cloudDestination.provider} on ${new Date(cloudDestination.lastSync).toLocaleDateString()}.`
        : backupDestination?.lastSync ? `Last mirrored over SSH on ${new Date(backupDestination.lastSync).toLocaleDateString()}.`
        : backupSync?.lastSync ? `Last mirrored to the backup drive on ${new Date(backupSync.lastSync).toLocaleDateString()}.`
        : cloudDestination || backupDestination || backupSync?.mounted ? "A destination is set up but nothing has been mirrored to it yet: run a sync from the Backups page."
        : "A disk failure should not take the backups with it: add a cloud destination, an SSH destination, or a backup drive.",
    },
    {
      // With no app installed there is nothing to back up yet, and the step does not count.
      id: "first-backup", group: "protect", title: "Back up your apps", view: "backups", optional: protectionKnown && protectable.length === 0,
      known: protectionKnown, done: protectable.length > 0 && backedUp.length === protectable.length,
      detail: !protectionKnown ? "BoxPilot could not read which apps have a backup."
        : protectable.length === 0 ? "No app to back up yet."
        : backedUp.length === protectable.length ? `Every app has a backup (${protectable.length}).`
        : backedUp.length ? `${backedUp.length} of ${protectable.length} apps have a backup; back up the rest on the Backups page.`
        : "No app has a backup yet. Back them all up once from the Backups page; a schedule keeps them current.",
    },
    {
      // A backup nobody has opened is a hope. The rehearsal (app.backup.verify) checks an archive
      // against its checksum and unpacks all of it into scratch space; the app keeps running.
      id: "restore-drill", group: "protect", title: "Rehearse a restore", view: "catalog", optional: protectionKnown && backedUp.length === 0 && !rehearsed,
      known: verifications !== null, done: rehearsed,
      ...(newestBackedUp ? { appId: String(newestBackedUp.id) } : {}),
      detail: rehearsed ? "A restore was rehearsed: the backup opened and held what it claimed."
        : backedUp.length ? "Prove a backup opens: BoxPilot checks it against its checksum and unpacks all of it into scratch space while the app keeps running. Open the app's Backups and choose Rehearse."
        : "Once an app has a backup, rehearse restoring it.",
    },
    {
      id: "recovery-kit", group: "protect", title: "Save the recovery kit", view: "repairs", optional: false,
      known: true, done: typeof recoveryKit?.savedAt === "string",
      detail: typeof recoveryKit?.savedAt === "string" ? `Saved ${new Date(recoveryKit.savedAt).toLocaleDateString()}${recoveryKit.how === "print" ? ", printed" : ""}. Save it again after big changes.`
        : "The steps to rebuild this server on new hardware, what to restore in which order, and who to call: print it or keep it somewhere other than this server.",
    },
    // The owner's own account (M61): nobody can reset the owner's password from the browser, so a
    // recovery code is their way back in. Members are reset by the owner and are not asked.
    ...(account?.role === "owner" ? [{
      id: "recovery-codes", title: "Save recovery codes for your account", view: "settings", optional: false,
      known: Number.isInteger(account.recoveryCodesRemaining), done: Number(account.recoveryCodesRemaining) > 0,
      detail: Number(account.recoveryCodesRemaining) > 0 ? `${account.recoveryCodesRemaining} unused recovery code${account.recoveryCodesRemaining === 1 ? "" : "s"} saved.`
        : "If the password and every passkey are lost, a recovery code is the way back in from the browser. Make them in Settings, Account & sign-in, and keep them somewhere other than this server.",
    }] : []),
    driveChecksItem(driveChecks),
    {
      id: "dns", title: "Block ads and trackers network-wide", view: "catalog", optional: true,
      known: Array.isArray(installedApps), done: installedApps.some((id) => dnsApps.includes(id)),
      detail: installedApps.some((id) => dnsApps.includes(id)) ? "A DNS blocker is installed; point your router at this server." : "Install Pi-hole or AdGuard Home from the catalog and point your router's DNS at this server.",
    },
    {
      id: "shares", title: "Share folders with your devices", view: "storage", optional: true,
      known: samba !== null || nfs !== null,
      done: Boolean((samba?.configured && samba.running !== false) || (nfs?.configured && nfs.running !== false)),
      detail: (samba?.configured && samba.running !== false) || (nfs?.configured && nfs.running !== false) ? "Shares are configured and being served."
        : samba?.configured || nfs?.configured ? "Shares are configured but the service that serves them is not running."
        : "Serve folders over SMB (Windows, macOS, phones) or NFS (Linux, VMs), bound to your tailnet.",
    },
    {
      id: "ups", title: "Protect against power cuts", view: "system", optional: true,
      known: ups !== null, done: Boolean(ups?.configured),
      detail: ups?.configured ? "UPS monitoring is set up." : "Plug a UPS's USB cable into this server and set up monitoring for a clean shutdown when the battery runs low.",
    },
  ];
  const required = items.filter((item) => !item.optional);
  const answered = required.filter((item) => item.known !== false);
  const protect = protectSteps.map((id) => items.find((item) => item.id === id)).filter((item) => item && !item.optional);
  return {
    items,
    protect: { steps: protect.map((item) => item.id), done: protect.filter((item) => item.done).length },
    done: answered.filter((item) => item.done).length,
    total: answered.length,
    unknown: required.length - answered.length,
    allEssentialDone: answered.length === required.length && answered.every((item) => item.done),
  };
}

const withLastSync = (destination, record) => (destination ? { ...destination, lastSync: record?.completedAt ?? null } : null);

/**
 * Gather evidence from the services the web process already has; every call tolerates failure.
 * `storage` is the shared lsblk/findmnt read (storage-inventory.mjs createStorageReader); without it
 * the drive item reads the drives itself.
 * `account` is the caller's role and unused recovery codes, for the item only the owner is asked.
 * @param {{ state?: any, helper?: any, notifications?: any, inventory?: any, network?: any, driveChecks?: typeof gatherDriveChecks, storage?: ReturnType<typeof import("./storage-inventory.mjs").createStorageReader> | null, account?: { role: string, recoveryCodesRemaining: number } | null }} [services]
 */
export async function gatherChecklistEvidence({ state, helper, notifications, inventory, network, driveChecks = gatherDriveChecks, storage = null, account = null } = {}) {
  const quiet = (promise) => promise.catch(() => null);
  const inventoryRead = quiet(inventory ? inventory.inspect() : Promise.resolve(null));
  const [firewall, apps, unattended, samba, nfs, machine, snapshot, topology, drives, protection] = await Promise.all([
    quiet(helper.request("firewall.inspect", {}, { timeoutMs: 15_000 })),
    quiet(helper.request("app.inspect", {}, { timeoutMs: 15_000 })),
    quiet(helper.request("apt.unattended.inspect", {}, { timeoutMs: 15_000 })),
    quiet(helper.request("samba.inspect", {}, { timeoutMs: 15_000 })),
    quiet(helper.request("nfs.inspect", {}, { timeoutMs: 15_000 })),
    quiet(helper.request("host.snapshot.inspect", {}, { timeoutMs: 15_000 })),
    inventoryRead,
    quiet(network ? network.inspect() : Promise.resolve(null)),
    // The drive item reads the inventory's SMART evidence; its own reads start alongside it.
    quiet(driveChecks({ smart: inventoryRead.then((value) => value?.storage?.smart ?? null), ...(storage ? { collect: storage } : {}) })),
    quiet(helper.request("app.backup.protection", {}, { timeoutMs: 15_000 })),
  ]);
  return {
    firewall,
    firewallProfile: state?.getSetting?.("firewallProfile", null) ?? null,
    installedApps: (apps?.applications ?? []).filter((app) => app.installed).map((app) => app.id),
    notifications: notifications?.describe?.() ?? null,
    unattended,
    // Each destination carries the time it last actually mirrored, which is what makes the item
    // done — being configured only means somebody filled in a form.
    backupDestination: withLastSync(state?.getSetting?.("backupDestination", null), state?.getSetting?.("backupDestinationLastSync", null)),
    cloudDestination: withLastSync(state?.getSetting?.("cloudDestination", null), state?.getSetting?.("cloudDestinationLastSync", null)),
    backupSync: machine?.sync ? { ...machine.sync.mount, lastSync: machine.sync.lastSync?.completedAt ?? machine.sync.lastSync ?? null } : null,
    samba,
    nfs,
    ups: snapshot?.power?.ups ?? null,
    tailscale: topology?.tailscale ?? snapshot?.network?.tailscale ?? null,
    driveChecks: drives,
    protection,
    verifications: state?.getSetting?.("appBackupVerifications", {}) ?? null,
    recoveryKit: state?.getSetting?.("recoveryKitSaved", null) ?? null,
    account,
  };
}
