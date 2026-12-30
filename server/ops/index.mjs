import { createRegistry } from "./registry.mjs";
import { setRegistryLookup } from "./risk.mjs";
import { prerequisiteOperations } from "./prerequisites.mjs";
import { aptOperations } from "./apt.mjs";
import { systemOperations } from "./system.mjs";
import { backupLimitOperations } from "./backup-limits.mjs";
import { housekeepingOperations } from "./housekeeping.mjs";
import { spaceOperations } from "./space.mjs";
import { performanceOperations } from "./performance.mjs";
import { localDnsOperations } from "./local-dns.mjs";
import { routerOperations } from "./router.mjs";
import { appOperations } from "./apps.mjs";
import { serviceOperations } from "./services.mjs";
import { userOperations } from "./users.mjs";
import { firewallOperations } from "./firewall.mjs";
import { storageOperations } from "./storage.mjs";
import { driveFileOperations } from "./drive-files.mjs";
import { controllerOperations } from "./controller.mjs";
import { vmOperations } from "./vms.mjs";
import { hostBackupOperations } from "./host-backup.mjs";
import { logOperations } from "./logs.mjs";
import { updateOperations } from "./update.mjs";
import { networkOperations } from "./network.mjs";
import { shareOperations } from "./shares.mjs";
import { sambaOperations } from "./samba.mjs";
import { nfsOperations } from "./nfs.mjs";
import { upsOperations } from "./ups.mjs";
import { powerOperations } from "./power.mjs";
import { fail2banOperations } from "./fail2ban.mjs";
import { backupCloudOperations } from "./backup-cloud.mjs";
import { tailscaleOperations } from "./tailscale.mjs";
import { connectorOperations } from "./connectors.mjs";
import { vpnOperations } from "./vpn.mjs";
import { notificationOperations } from "./notifications.mjs";
import { agentsOperations } from "./agents.mjs";
import { zulipOperations } from "./zulip.mjs";
import { financialAuthorityOperations } from "./financialauthority.mjs";
import { dnsResilienceOperations } from "./dns-resilience.mjs";
import { heartbeatOperations } from "./heartbeat.mjs";
import { cloudflareOperations } from "./cloudflare.mjs";
import { agentsCloudOperations } from "./agents-cloud.mjs";
import { internalReadOperations } from "./internal-reads.mjs";
import { privateAppOperations } from "./private-apps.mjs";
import { auditOperations } from "./audit.mjs";
import { repositoryUpdateOperations } from "./repository-updates.mjs";
import { websiteUpdateOperations } from "./website-updates.mjs";
import { siteTrafficOperations } from "./site-traffic.mjs";
import { runtimeOperations } from "./runtimes.mjs";

/** The default registry used by the helper and the web service. Add new operation modules here. */
export const operationModules = [prerequisiteOperations, aptOperations, systemOperations, appOperations, backupLimitOperations, serviceOperations, userOperations, firewallOperations, storageOperations, driveFileOperations, controllerOperations, vmOperations, hostBackupOperations, logOperations, updateOperations, networkOperations, shareOperations, sambaOperations, nfsOperations, upsOperations, powerOperations, fail2banOperations, backupCloudOperations, tailscaleOperations, housekeepingOperations, spaceOperations, performanceOperations, localDnsOperations, routerOperations, connectorOperations, vpnOperations, notificationOperations, agentsOperations, zulipOperations,
  // M39: DNS that survives this server being off, and the heartbeat that says it is up.
  dnsResilienceOperations, heartbeatOperations,
  // M42: publish an app to the internet through Cloudflare Tunnel.
  cloudflareOperations,
  // M45.3: Claude for the agents, through the model gateway.
  agentsCloudOperations,
  // Reads the web side's own services make: once a hand-written allowlist in the helper protocol.
  internalReadOperations,
  // FinancialAuthority's own restore points, from its sheet.
  financialAuthorityOperations,
  // M71: the owner's own apps, from a private catalog and a registry the helper is signed in to.
  privateAppOperations,
  // M117: the read-only audit of the owner's Cloudflare account and GitHub repositories.
  auditOperations,
  // Updates in the owner's repositories, with a GitHub token of their own (ADR-024).
  repositoryUpdateOperations,
  websiteUpdateOperations,
  // Site traffic: each website's traffic as Cloudflare saw it, read with the tunnel's API token.
  siteTrafficOperations,
  // Node.js, PHP and Python: what is installed, and moving Node to a newer release.
  runtimeOperations];
export const registry = createRegistry(operationModules);
setRegistryLookup((id) => registry.get(id));
export { createRegistry, defineOperation, validateParameters, riskTiers } from "./registry.mjs";
