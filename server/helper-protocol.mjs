import { registry } from "./ops/index.mjs";
import { fixedRun } from "./exec.mjs";
import { createRunUnitClient } from "./run-unit.mjs";
import { createCredentialStore } from "./credentials.mjs";
import { createPrivateCatalogStore } from "./private-catalog.mjs";
import { createRegistryAuth } from "./registry-auth.mjs";
import { createVpnProfileStore } from "./vpn-profile.mjs";
import { createAppHelper } from "./app-helper.mjs";
import { createBackupLimits } from "./backup-limits.mjs";
import { createHostInspectHelper } from "./host-inspect-helper.mjs";
import { createVmCloudHelper } from "./vm-cloud.mjs";
import { createJobLogWriter, serviceGroupId, jobIdPattern } from "./job-log.mjs";
import { helperProtocolVersion } from "./helper-response.mjs";
import { createVmHelper } from "./vm-helper.mjs";
import { createVmMediaHelper } from "./vm-media-helper.mjs";
import { createVmProtectionHelper } from "./vm-protection-helper.mjs";
import { createVmRecoveryHelper } from "./vm-recovery-helper.mjs";
import { createVmRetentionHelper } from "./vm-retention-helper.mjs";
import { createVmRestoreDrillHelper } from "./vm-restore-drill-helper.mjs";
import { createPrerequisiteHelper } from "./prerequisite-helper.mjs";
import { createLibvirtFoundationHelper } from "./libvirt-foundation-helper.mjs";
import { createControllerBackupHelper } from "./controller-backup-helper.mjs";
import { createControllerProtectionHelper } from "./controller-protection-helper.mjs";
import { createControllerRetentionHelper } from "./controller-retention-helper.mjs";
import { createMachineSnapshotHelper } from "./machine-snapshot-helper.mjs";

export const helperOperations = new Set(registry.ids());

export function validateHelperRequest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "Request must be an object";
  if (value.version !== helperProtocolVersion) return "Unsupported helper protocol version";
  if (typeof value.id !== "string" || !/^[a-f0-9-]{36}$/.test(value.id)) return "Request id must be a UUID";
  if (!helperOperations.has(value.operation)) return "Operation is not allowlisted";
  if (value.context !== undefined) {
    if (!value.context || typeof value.context !== "object" || Array.isArray(value.context)) return "Request context must be an object";
    const keys = Object.keys(value.context);
    if (keys.some((key) => key !== "jobId" && key !== "budgetMs")) return "Request context accepts only jobId and budgetMs";
    if (value.context.jobId !== undefined && (typeof value.context.jobId !== "string" || !jobIdPattern.test(value.context.jobId))) return "Request context jobId must be a UUID";
    // A job given more time (M30.3) says so here. Only an operation that offers more time accepts
    // it, and only between its normal budget and its declared maximum. The web side sends it for
    // those jobs alone, so an older helper, which accepts only jobId, still runs everything else.
    if (value.context.budgetMs !== undefined) {
      const operation = registry.get(value.operation);
      if (!operation?.maxTimeoutMs || !Number.isInteger(value.context.budgetMs) || value.context.budgetMs < operation.timeoutMs || value.context.budgetMs > operation.maxTimeoutMs) return "Request context budgetMs is outside what this operation allows";
    }
  }
  if (!value.parameters || typeof value.parameters !== "object" || Array.isArray(value.parameters)) return "Parameters must be an object";
  return registry.validate(value.operation, value.parameters);
}

export async function executeHelperOperation(request, dependencies = {}) {
  const { hostInspect = createHostInspectHelper(), controllerBackups = createControllerBackupHelper(), controllerProtection = createControllerProtectionHelper(), controllerRetention = createControllerRetentionHelper(), prerequisites = createPrerequisiteHelper(), foundation = createLibvirtFoundationHelper(), vmMedia = createVmMediaHelper(), virtualization = createVmHelper(), vmProtection = createVmProtectionHelper(), vmRetention = createVmRetentionHelper(), vmRestoreDrill = createVmRestoreDrillHelper(), vmRecovery = createVmRecoveryHelper(), machineSnapshot = createMachineSnapshotHelper() } = dependencies;
  const error = validateHelperRequest(request);
  if (error) return { version: helperProtocolVersion, id: request?.id ?? null, ok: false, error, code: "invalid_request" };
  const jobLog = createJobLogWriter({ jobId: request.context?.jobId ?? null, gid: serviceGroupId() });
  const progress = (line, stream) => { void jobLog.append(line, stream); };
  // How much more time than normal this run has (1 = the normal budget). Operations that offer
  // more time grow the limits of their slow steps by it; the rest never read it.
  const timeScale = registry.budgetFor(request.operation, request.context?.budgetMs ?? null) / registry.timeoutFor(request.operation);
  // Every service the ops can name is passed explicitly (with its default), so a
  // dependency missing from the caller's set can never reach an op as undefined.
  try {
    return { version: helperProtocolVersion, id: request.id, ok: true, result: await registry.execute(request.operation, request.parameters, { run: fixedRun, runUnit: dependencies.runUnit ?? createRunUnitClient({ run: fixedRun }), apps: dependencies.apps ?? createAppHelper(), backupLimits: dependencies.backupLimits ?? createBackupLimits({ mountState: machineSnapshot.mountState }), vmCloud: dependencies.vmCloud ?? createVmCloudHelper(), credentials: dependencies.credentials ?? createCredentialStore(), vpnProfile: dependencies.vpnProfile ?? createVpnProfileStore(), privateCatalog: dependencies.privateCatalog ?? createPrivateCatalogStore(), registryAuth: dependencies.registryAuth ?? createRegistryAuth(), ...dependencies, hostInspect, controllerBackups, controllerProtection, controllerRetention, prerequisites, foundation, vmMedia, virtualization, vmProtection, vmRetention, vmRestoreDrill, vmRecovery, machineSnapshot, progress, jobLog, timeScale }) };
  } finally { await jobLog.flush(); }
}
