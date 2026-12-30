/**
 * Root-side task table for boxpilot-run@.service. Keys are task ids written into the
 * approval spec by the helper; values run as root with network access.
 * Keep this list explicit — it is the only thing the template unit will execute.
 */
import { aptAutoremove, aptInstall, aptRemove, aptRepair, aptUnattendedSet, aptUpdate, aptUpgrade } from "./apt.mjs";
import { dockerLoggingDefaults, setHostname, setLocale, setSwappiness, setTimezone, systemPowerOff, systemReboot } from "./system.mjs";
import { sshPasswordAuthSet, userAdd, userKeysImport, userKeysList, userKeysRemove, userLock, userRemove, userSudoSet, userUnlock } from "./users.mjs";
import { firewallProfileApply, firewallRuleAdd, firewallRuleDelete, firewallRuleNarrow, firewallSet } from "./firewall.mjs";
import { storageCheck, storageClearMark, storageFormat, storageLvmExtend, storageLvmSnapshotCreate, storageLvmSnapshotDelete, storageLvmSnapshotRollback, storageMount, storageRemount, storageUnmount, swapFileSet } from "./storage.mjs";
import { powerOffCheck, storageDockerOrder, storageSafelyRemove, storageVolumeState } from "./drive-shutdown.mjs";
import { clearBootPartitionMark } from "./boot-partition.mjs";
import { storageWritable } from "./drive-writable.mjs";
import { driveFilesEmpty, driveFilesRestore, driveFilesTrash } from "./drive-files.mjs";
import { shareMount, shareReconnect, shareUnmount } from "./shares.mjs";
import { moveBackupMount } from "./backup-mount-move.mjs";
import { appDataMove } from "./app-data-move.mjs";
import { storageCopyDrive, storageSwapDrive } from "./drive-copy.mjs";
import { smartSelfTest } from "./smart-selftest.mjs";
import { storageTestDrive } from "./drive-test.mjs";
import { restoreConfigApply, restoreConfigKeep, restoreConfigRevertStale } from "./restore-config.mjs";
import { housekeepingRemoveTrees } from "./housekeeping.mjs";
import { aptClean, journalVacuum } from "./space.mjs";
import { routerConnect, routerInspect, routerLeases } from "./router.mjs";
import { dnsBlockerVerify } from "./dns-check.mjs";
import { restoreNameLookups } from "./name-lookups.mjs";
import { sambaApply, sambaDiscoverySet, sambaRecycleEmpty, sambaShareWritable, sambaUserRemove, sambaUserSet } from "./samba.mjs";
import { fsSnapshotCreate, fsSnapshotDelete } from "./fs-snapshots.mjs";
import { nfsApply } from "./nfs.mjs";
import { upsSetup } from "./ups.mjs";
import { powerHardware } from "./power.mjs";
import { watchdogDisable, watchdogEnable } from "./watchdog.mjs";
import { wakeOnLanSet } from "./wake-on-lan.mjs";
import { fail2banApply } from "./fail2ban.mjs";
import { backupCloudFetch, backupCloudSetup, backupCloudSnapshots, backupCloudSync, backupCloudTest } from "./backup-cloud.mjs";
import { tailscaleSet } from "./tailscale.mjs";
import { auditCollect, auditTokenCheck, auditUpdates } from "./audit.mjs";
import { repositorySecurityEnable, repositoryUpdatesMerge, repositoryUpdatesSetup, repositoryUpdatesSkip, repositoryUpdatesTokenCheck } from "./repository-updates.mjs";
import { websiteBuildsConnect, websiteUpdatesDeploy, websiteUpdatesTokenCheck } from "./website-updates.mjs";
import { siteTrafficCollect } from "./site-traffic.mjs";
import { ensureCloudImage } from "./cloud-images.mjs";
import { systemUpdate } from "./update.mjs";
import { backupRemoteKeygen, backupRemoteSync, backupRemoteTest } from "./backup-remote.mjs";
import { networkWake } from "./network.mjs";
import { webBindSet } from "./web-bind.mjs";
import { webTlsProvision } from "./web-tls.mjs";
import { probeAddresses, waitForAnswer } from "./reachability.mjs";
import { httpRequest } from "./http-request.mjs";
import { agentsConnectorSync, agentsDisable, agentsEnable, agentsInstall, agentsModelDownload, agentsModelRemove } from "./agents.mjs";
import { hostListeners } from "./listeners.mjs";
import { zulipCheck, zulipEvents, zulipPoll, zulipPost } from "./zulip.mjs";
import { dnsFallbackRehearse } from "./dns-rehearsal.mjs";
import { heartbeatConfigure, heartbeatPing } from "./heartbeat.mjs";
import { cloudflareCheck, cloudflareConnect, cloudflarePublish, cloudflareUnpublish } from "./cloudflare.mjs";
import { modelGatewayCap, modelGatewayConnect, modelGatewayDisconnect } from "./model-gateway.mjs";
import { databaseCopyRestore } from "./database-restore.mjs";
import { nodeInstall, nodeRemove, nodeStage } from "./runtimes.mjs";
import { catalogPinsRead } from "./catalog-pins.mjs";
import { composerInstall, composerRemove, npmUpdate, pipxUpdate } from "./tools.mjs";

export const tasks = Object.freeze({
  "apt.update": aptUpdate,
  "apt.repair": aptRepair,
  "apt.upgrade": aptUpgrade,
  "apt.install": aptInstall,
  "apt.remove": aptRemove,
  "apt.autoremove": aptAutoremove,
  "apt.unattended": aptUnattendedSet,
  "runtime.node.stage": nodeStage,
  "runtime.node.install": nodeInstall,
  "runtime.node.remove": nodeRemove,
  "runtime.npm.update": npmUpdate,
  "runtime.composer.install": composerInstall,
  "runtime.composer.remove": composerRemove,
  "runtime.pipx.update": pipxUpdate,
  "system.reboot": systemReboot,
  "system.poweroff": systemPowerOff,
  "system.poweroff-check": powerOffCheck,
  "system.hostname": setHostname,
  "system.timezone": setTimezone,
  "system.swappiness": setSwappiness,
  "system.locale": setLocale,
  "docker.logging": dockerLoggingDefaults,
  "users.add": userAdd,
  "users.keys-import": userKeysImport,
  "users.keys-list": userKeysList,
  "users.keys-remove": userKeysRemove,
  "users.sudo": userSudoSet,
  "users.lock": userLock,
  "users.unlock": userUnlock,
  "users.remove": userRemove,
  "ssh.password-auth": sshPasswordAuthSet,
  "firewall.set": firewallSet,
  "firewall.rule-add": firewallRuleAdd,
  "firewall.rule-narrow": firewallRuleNarrow,
  "firewall.rule-delete": firewallRuleDelete,
  "firewall.profile-apply": firewallProfileApply,
  "storage.mount": storageMount,
  "storage.unmount": storageUnmount,
  "storage.remount": storageRemount,
  "storage.writable": storageWritable,
  "storage.check": storageCheck,
  "storage.safely-remove": storageSafelyRemove,
  "storage.copy-drive": storageCopyDrive,
  "storage.swap-drive": storageSwapDrive,
  "storage.files.trash": driveFilesTrash,
  "storage.files.restore": driveFilesRestore,
  "storage.files.trash.empty": driveFilesEmpty,
  "storage.clear-mark": storageClearMark,
  "storage.boot-mark-clear": clearBootPartitionMark,
  "storage.docker-order": storageDockerOrder,
  "storage.volume-state": storageVolumeState,
  "storage.backup-relocate": moveBackupMount,
  "app.data-move": appDataMove,
  "storage.smart-selftest": smartSelfTest,
  "storage.test-drive": storageTestDrive,
  "host.restore-config-apply": restoreConfigApply,
  "host.restore-config-keep": restoreConfigKeep,
  "host.restore-config-revert-stale": restoreConfigRevertStale,
  "storage.format": storageFormat,
  "storage.swapfile": swapFileSet,
  "storage.lvm-extend": storageLvmExtend,
  "storage.lvm-snapshot-create": storageLvmSnapshotCreate,
  "storage.lvm-snapshot-delete": storageLvmSnapshotDelete,
  "storage.lvm-snapshot-rollback": storageLvmSnapshotRollback,
  "housekeeping.remove-trees": housekeepingRemoveTrees,
  "journal.vacuum": journalVacuum,
  "apt.clean": aptClean,
  "router.connect": routerConnect,
  "router.inspect": routerInspect,
  "dns.blocker.verify": (parameters) => dnsBlockerVerify(parameters),
  "dns.lookups-restore": (parameters, context) => restoreNameLookups(parameters, context),
  "app.reachability.probe": (parameters) => probeAddresses(parameters),
  "app.health.http": (parameters) => waitForAnswer(parameters),
  "host.listeners": (parameters, context) => hostListeners(parameters, context),
  "http.request": (parameters) => httpRequest(parameters),
  "web.bind.set": (parameters) => webBindSet(parameters),
  "web.tls.provision": (parameters) => webTlsProvision(parameters),
  "router.leases": routerLeases,
  "share.mount": shareMount,
  "share.unmount": shareUnmount,
  "share.reconnect": shareReconnect,
  "storage.fs-snapshot.create": fsSnapshotCreate,
  "storage.fs-snapshot.delete": fsSnapshotDelete,
  "samba.apply": sambaApply,
  "samba.recycle.empty": sambaRecycleEmpty,
  "samba.discovery.set": sambaDiscoverySet,
  "samba.share.writable": sambaShareWritable,
  "samba.user.set": sambaUserSet,
  "samba.user.remove": sambaUserRemove,
  "nfs.apply": nfsApply,
  "ups.setup": upsSetup,
  // Keeping the house running when the server does not (M39): the watchdog and Wake-on-LAN.
  "power.hardware": (parameters, context) => powerHardware(parameters, context),
  "power.watchdog.enable": (parameters, context) => watchdogEnable(parameters, context),
  "power.watchdog.disable": (parameters, context) => watchdogDisable(parameters, context),
  "power.wake-on-lan.set": (parameters, context) => wakeOnLanSet(parameters, context),
  "fail2ban.apply": fail2banApply,
  "backup.cloud.setup": backupCloudSetup,
  "backup.cloud.test": backupCloudTest,
  "backup.cloud.sync": backupCloudSync,
  // M91: the machine snapshots in the bucket, and one fetched into the local store for the restore.
  "backup.cloud.snapshots": backupCloudSnapshots,
  "backup.cloud.fetch": backupCloudFetch,
  "tailscale.set": tailscaleSet,
  "vm.cloud-image.ensure": ensureCloudImage,
  "system.update": systemUpdate,
  "database.copy.restore": databaseCopyRestore,
  "backup.remote.keygen": backupRemoteKeygen,
  "backup.remote.test": backupRemoteTest,
  "backup.remote.sync": backupRemoteSync,
  "network.wake": networkWake,
  // The agents runtime (M37): Unsloth, the capped runner unit, and its models.
  "agents.install": (parameters, context) => agentsInstall(parameters, context),
  "agents.enable": (parameters, context) => agentsEnable(parameters, context),
  "agents.disable": (parameters, context) => agentsDisable(parameters, context),
  "agents.model.download": (parameters, context) => agentsModelDownload(parameters, context),
  "agents.connector.sync": (parameters, context) => agentsConnectorSync(parameters, context),
  "agents.model.remove": (parameters, context) => agentsModelRemove(parameters, context),
  // The model gateway (M45.3): the Claude key root-only, the monthly cap, the gateway on and off.
  "model-gateway.connect": (parameters, context) => modelGatewayConnect(parameters, context),
  "model-gateway.cap": (parameters, context) => modelGatewayCap(parameters, context),
  "model-gateway.disconnect": (parameters, context) => modelGatewayDisconnect(parameters, context),
  "agents.zulip.check": (parameters, context) => zulipCheck(parameters, context),
  "agents.zulip.post": (parameters, context) => zulipPost(parameters, context),
  "agents.zulip.poll": (parameters, context) => zulipPoll(parameters, context),
  "agents.zulip.events": (parameters, context) => zulipEvents(parameters, context),
  // M39: whether the router falls back when the DNS app here is away, and the heartbeat's timer.
  "dns.fallback.rehearse": (parameters, context) => dnsFallbackRehearse(parameters, context),
  "heartbeat.configure": (parameters, context) => heartbeatConfigure(parameters, context),
  "heartbeat.ping": (parameters, context) => heartbeatPing(parameters, context),
  // M42: Cloudflare's API, for publishing an app through the tunnel. Each reads the API token itself.
  "cloudflare.connect": (parameters, context) => cloudflareConnect(parameters, { log: context?.log }),
  "cloudflare.publish": (parameters, context) => cloudflarePublish(parameters, { log: context?.log }),
  "cloudflare.unpublish": (parameters, context) => cloudflareUnpublish(parameters, { log: context?.log }),
  "cloudflare.check": (parameters, context) => cloudflareCheck(parameters, { log: context?.log }),
  // M117: the audit's reads, with the read-only tokens only these tasks hold.
  "audit.collect": (parameters, context) => auditCollect(parameters, { log: context?.log }),
  "catalog.pins.read": (parameters, context) => catalogPinsRead(parameters, { log: context?.log, run: context?.run }),
  "audit.updates": (parameters, context) => auditUpdates(parameters, { log: context?.log }),
  "audit.token.check": (parameters) => auditTokenCheck(parameters),
  // Updates in the owner's repositories (ADR-024), with the one token here that can change them.
  "repository.updates.merge": (parameters, context) => repositoryUpdatesMerge(parameters, { log: context?.log }),
  "repository.updates.skip": (parameters, context) => repositoryUpdatesSkip(parameters, { log: context?.log }),
  "repository.updates.setup": (parameters, context) => repositoryUpdatesSetup(parameters, { log: context?.log }),
  "repository.security.enable": (parameters, context) => repositorySecurityEnable(parameters, { log: context?.log }),
  "website.updates.deploy": (parameters, context) => websiteUpdatesDeploy(parameters, { log: context?.log }),
  "website.updates.token.check": (parameters) => websiteUpdatesTokenCheck(parameters),
  "website.builds.connect": (parameters, context) => websiteBuildsConnect(parameters, { log: context?.log }),
  "repository.updates.token.check": () => repositoryUpdatesTokenCheck(),
  // Site traffic: Cloudflare's analytics for every domain, with the API token only root tasks read.
  "traffic.collect": (parameters, context) => siteTrafficCollect(parameters, { log: context?.log }),
});

export function taskIds() {
  return Object.keys(tasks);
}
