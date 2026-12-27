import { describe, expect, it } from "vitest";
import { escalationRiskHooks } from "./escalation.mjs";
import { registry } from "./index.mjs";

/**
 * Every operation an operator may approve alone that takes a path, a name, a list or free text, and
 * why it cannot reach what a high operation guards (ADR-015). A new one fails this test until
 * someone has looked: give it a hook in escalation.mjs, make it high or owner-only, or say here why
 * it needs neither. The reasons are the 2026-10 reviews' findings, kept short.
 */
const reviewed = {
  "managed-files.accept": "one of five fixed paths, and it writes only BoxPilot's own ledger: the server's files are not touched",
  "prerequisite.smartmontools.install": "installs one pinned package version the web side approved",
  "prerequisite.drive-tools.install": "installs a fixed package set, versions pinned",
  "prerequisite.restic.install": "installs one pinned package version",
  "prerequisite.docker.install": "installs one pinned package version",
  "prerequisite.virtualization.install": "installs a fixed package set, versions pinned",
  "prerequisite.apt-metadata.refresh": "apt-get update; the parameter is a freshness stamp",
  "apt.upgrade": "--no-remove, and `upgrade` never removes; routine security updates stay one approval",
  "apt.install": "--no-remove: a trailing \"-\" or a Conflicts is refused by apt; removals are apt.remove's",
  "system.locale.set": "strict pattern, must already be generated, passed as one argument",
  "system.hostname.set": "strict hostname pattern, passed as one argument",
  "system.timezone.set": "timedatectl validates the zone, passed as one argument",
  "compose.project.action": "strict project-name pattern, fixed actions",
  "app.serve.set": "refuses a tailnet port whose Serve entry is not this app's (servesThisApp)",
  "app.rollback": "the version comes from the app's own recorded history, limited to its catalog image",
  "app.update.hold": "changes only whether updates may move that app; the app itself is not touched (M59)",
  "app.update.skip": "skips only the catalog's current version of that app; the app itself is not touched (M59)",
  "homepage.sync": "host is a strict hostname pattern, and one that is not this server's own name or address is high (homepageHostRisk)",
  "app.backup.verify": "backup name pattern; reads an archive BoxPilot wrote",
  "app.backup.restore-path": "relative-path validation, staged extraction, links refused, compose and boxpilot.json reviewed",
  "storage.smart.selftest": "a whole-disk device pattern or all; starts the drive's own read-only self-test",
  "app.data.move": "copies the app's own folder into a new or empty folder on a managed drive under /mnt, never the backup drive: a data root app.reconfigure already lets an operator choose; the old folder is kept, and an app holding a folder outside the data roots or the backups is high (dataMoveRisk)",
  "app.uninstall": "keeps the app's data folder",
  "app.reinstall": "rebuilds from the saved compose project or the catalog",
  "app.vpn.killswitch.drill": "fixed drill against the app's own VPN sidecar",
  "app.update": "moves to the catalog's image for the app",
  "app.update.many": "app.update for each named app: the catalog's image, nothing the caller chooses",
  "app.update.available": "app.update for each installed app the catalog has a newer image for; the caller only chooses apps to leave out",
  "app.exposure.set": "fixed modes; never serves or withdraws a tailnet port whose Serve entry is not this app's",
  "app.password.set": "newlines refused; the app's own admin password",
  "app.model.pull": "model-name pattern, passed as one argument to the app's own runtime",
  "app.model.remove": "model-name pattern; a model can be pulled again",
  "app.action": "fixed actions on the app's own containers",
  "app.financialauthority.restorepoint.make": "its one field is an enum of the app's own id; the app copies its database beside its other copies",
  "app.financialauthority.backups.check": "its one field is an enum of the app's own id; SQLite reads that database and its newest copies",
  "firewall.rule.add": "SSH, Tailscale and BoxPilot's own ports are refused in the task",
  "firewall.rule.narrow": "narrows only: the new source must be a private LAN range, and SSH, Tailscale and BoxPilot's own ports are refused in the task",
  "firewall.rule.delete": "the same protected ports are refused",
  "storage.fs-snapshot.create": "creates a snapshot; nothing is removed",
  "storage.check": "a managed drive by name; fsck after the holders are stopped",
  "storage.test-drive": "a managed drive by name; reads only, after the holders are stopped",
  "storage.dirty-mark.clear": "a managed drive by name, after a clean check",
  "storage.remount": "a managed drive by name",
  "storage.writable": "a managed drive by name; ownership to the apps user",
  "storage.safely-remove": "a managed drive by name; refused while an app uses it, and its fstab entry is kept",
  "storage.copy-drive": "managed drives by name, never the backup drive; writes only onto an empty drive or folder, or one holding this drive's own copy, refuses one an app uses, and deletes nothing; the folder is plain names inside the destination",
  "storage.swap-drive": "managed drives by name, never the backup drive; needs a finished, compared copy made by storage.copy-drive, saves fstab first and puts it and both mounts back if the copy does not mount",
  "storage.unmount": "a managed drive by name; a disk that is in use is refused",
  "storage.lvm.extend": "grows a volume into free space; no data loss",
  "storage.lvm.snapshot.create": "creates a snapshot; name patterns",
  "storage.lvm.snapshot.delete": "pattern limited to BoxPilot's own snapshot volumes (owner-only with #489)",
  "storage.fs-snapshot.delete": "btrfs limited to .boxpilot-snapshots (owner-only with #489)",
  "controller.backup.protect": "backup id pinned by the prepare hook; copies, never prunes",
  "controller.backup.retention.apply": "snapshot set pinned by the prepare hook; never prunes",
  "vm.cloud.create": "allow-listed keys, YAML.stringify, user/package/key patterns, fixed runcmd; root only inside the guest",
  "vm.media.import": "candidates from a listing that skips links, fixed roots, hashes pinned",
  "vm.export.create": "VM name pattern; writes under the export root",
  "vm.export.protect": "export id pinned; copies off the box to the destination the owner set",
  "vm.backup.retention.apply": "snapshot set pinned by the prepare hook; never prunes",
  "vm.backup.restore-drill": "isolated transient guest with no network; disks refused with a backing file",
  "vm.recovery.create": "parameters pinned by the prepare hook; no network interface",
  "vm.foundation.initialize": "fixed libvirt layout",
  "vm.action": "VM name pattern, fixed actions",
  "vm.force-off": "power-off of a guest; it can be started again",
  "vm.snapshot.create": "creates a snapshot; name patterns",
  "host.snapshot.create": "writes a snapshot to the snapshot root",
  "host.snapshot.restores.discard": "timestamp pattern; deletes only review copies under the snapshot root",
  "backup.remote.test": "the destination the owner saved replaces the request's (prepare hook)",
  "backup.remote.sync": "the destination the owner saved replaces the request's (prepare hook)",
  "network.wake": "MAC pattern; sends a wake packet",
  "share.unmount": "a managed share by name",
  "share.reconnect": "a managed share by name",
  "samba.share.writable": "a configured share by name; ownership to the apps user",
  "samba.user.set": "refuses root and accounts below uid 1000 it did not create; password on stdin",
  "samba.user.remove": "only accounts BoxPilot created",
  "fail2ban.unban": "one address (net.isIP, no prefix or zone) passed as one argument; lifts a ban fail2ban lifts itself when it runs out",
  "ups.setup": "enum- or pattern-bound fields, no quotes or newlines; password generated",
  "power.wake-on-lan.set": "interface must be one listed from /sys/class/net",
  "housekeeping.reclaim": "category enum; keeps 3 backups per app; unreadable snapshots refused",
  "runtime.node.update": "a release number only: newer than the one in use and in its line, from nodejs.org with its checksum; BoxPilot goes back to the old one if it is not well",
  "runtime.node.install": "a release number only, from nodejs.org with its checksum; new commands beside BoxPilot's Node.js, and a name that is somebody else's is refused",
  "runtime.npm.update": "only a package that is already global there, a plain version newer than it, from npmjs.com with no install scripts run; the old one comes back if a command stops answering",
  "runtime.composer.install": "a plain version only, from getcomposer.org with its checksum; a composer that is somebody else's is left alone",
  "runtime.pipx.update": "only a tool that account already has, as that account and never as root in a home; pipx chooses the release from PyPI",
  "dns.fallback.rehearse": "IPv4 patterns, app from an enum; a safety timer restarts DNS",
};

describe("every free-form operation an operator approves alone has been looked at", () => {
  const unattended = registry.ids().map((id) => registry.get(id))
    .filter((operation) => !operation.readOnly && !operation.internal && operation.risk !== "high" && operation.minimumRole !== "owner")
    .filter((operation) => Object.values(operation.parameters?.fields ?? {}).some((field) => ["string", "array", "object"].includes(field.type)));

  // This test's whole value is the size of `unattended`: an empty list satisfies "every one has
  // been looked at" without looking at anything, so a broken import or a filter that stops matching
  // would pass in silence (M54). 82 at the time of writing.
  it("is asked of every such operation, not of an empty list", () => {
    expect(unattended.length).toBeGreaterThan(60);
  });

  it("has a hook in escalation.mjs or a reason here", () => {
    const unlooked = unattended.map((operation) => operation.id).filter((id) => !(id in escalationRiskHooks) && !(id in reviewed));
    expect(unlooked, "add a hook in escalation.mjs, raise the tier, or give the reason in reviewed").toEqual([]);
  });

  it("names no operation that has gone or now has a hook", () => {
    expect(Object.keys(reviewed).filter((id) => !registry.get(id) || id in escalationRiskHooks)).toEqual([]);
  });
});
