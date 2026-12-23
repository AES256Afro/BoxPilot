/**
 * The runtime that runs the model, as the Agents section shows it: the settings, the model library
 * with each model's measured speed and whether it fits, what the helper found installed, and the
 * newest small Qwen; what agents.runtime.install and agents.model.switch leave behind; and the daily
 * check for a newer model, which only ever proposes a switch. Part of the agents service (service.mjs),
 * which hands it what it uses (M70: moved out of service.mjs).
 */
import { validatePlan } from "../assistant/plan.mjs";
import { runnerCaps } from "./caps.mjs";
import { agentsRuntimeKey, runtimeCheckKey, runtimeInstallKey } from "./common.mjs";
import { downloadPreview, findNewerQwen, modelLibrary, testedUnslothVersion } from "./models.mjs";

/**
 * @param {{
 *   state: any, store: any, now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit, personOf: BoxPilot.Agents.PersonOf,
 *   helper: any, registry: any, fetchJson: any, secretEnvNamesFor: ((appId: string) => Promise<string[]> | string[]) | null,
 *   moduleSettings: () => any, runtimeSettings: () => any, runnerStatus: () => any, capsNow: () => any,
 *   measuredSpeedOf: (model: any) => any,
 * }} deps
 */
export function createAgentRuntime({ state, store, now, audit, personOf, helper, registry, fetchJson, secretEnvNamesFor, moduleSettings, runtimeSettings, runnerStatus, capsNow, measuredSpeedOf }) {
  async function runtimeState(caller) {
    const person = personOf(caller);
    const runtime = runtimeSettings();
    // agents.runtime.inspect is an operator read (ADR-003): not run for a viewer on this route's behalf.
    const inspected = helper && ["owner", "operator"].includes(person.role) ? await helper.request("agents.runtime.inspect", {}, { timeoutMs: 45_000 }).catch(() => null) : null;
    const check = state.getSetting?.(runtimeCheckKey, null);
    return {
      settings: person.role === "owner" ? runtime : { driver: runtime.driver, repo: runtime.repo, file: runtime.file },
      library: modelLibrary.map((model) => ({ ...model, measured: measuredSpeedOf(model), preview: downloadPreview(model), fitsCap: model.memoryBytes <= runnerCaps.memoryMaxBytes, downloaded: Boolean(inspected?.models?.some((entry) => entry.repo === model.repo && entry.file === model.file && entry.complete)), current: model.repo === runtime.repo && model.file === runtime.file })),
      installed: inspected ? { runtime: inspected.runtime ?? null, service: inspected.service ?? null, models: inspected.models ?? [], diskFreeBytes: inspected.diskFreeBytes ?? null } : null,
      newer: check?.newer ?? null,
      checkedAt: check?.checkedAt ?? null,
      unsloth: { ...(state.getSetting?.(runtimeInstallKey, null) ?? { version: null, installerSha256: null, installedAt: null }), testedVersion: testedUnslothVersion },
      runner: runnerStatus(),
      caps: capsNow(),
    };
  }

  /**
   * agents.runtime.install finished: which Unsloth it installed, kept so the Agents section can say
   * when that is not the release the spike measured (the installer always takes the newest).
   */
  function noteRuntimeInstalled(result, { actorId = null } = {}) {
    if (!result?.installed) return null;
    const installed = {
      version: typeof result.version === "string" ? result.version.replace(/[^A-Za-z0-9.+ -]/g, "").trim().slice(0, 60) || null : null,
      installerSha256: /^[a-f0-9]{64}$/.test(result.installerSha256 ?? "") ? result.installerSha256 : null,
      installedAt: now().toISOString(),
    };
    state.setSetting(runtimeInstallKey, installed, { updatedBy: actorId });
    audit("agents.runtime.installed", { actorId, details: { version: installed.version, tested: installed.version?.includes(testedUnslothVersion) ?? false } });
    return installed;
  }

  /** agents.model.switch finished: the helper found the model downloaded whole, so the next run uses it. */
  function useModel(result, { actorId = null } = {}) {
    if (!result?.repo || !result?.file) return null;
    const next = { ...runtimeSettings(), repo: result.repo, file: result.file, projector: result.projector ?? null, quant: result.quant };
    state.setSetting(agentsRuntimeKey, next, { updatedBy: actorId });
    audit("agents.model.switched", { actorId, details: { repo: result.repo, file: result.file } });
    // The model server running the old one stops at its next idle check, or when the next run asks.
    return next;
  }

  /** Daily: is there a newer small Qwen? If so, a card - never a switch. */
  async function checkForNewerModel() {
    const settings = moduleSettings();
    const runtime = runtimeSettings();
    if (!settings.enabled || runtime.driver !== "unsloth" || !fetchJson) return null;
    const newer = await findNewerQwen({ current: { repo: runtime.repo }, fetchJson }).catch(() => null);
    state.setSetting?.(runtimeCheckKey, { checkedAt: now().toISOString(), newer }, { updatedBy: null });
    if (!newer) return null;
    const title = `Switch agents to ${newer.repo.replace(/^unsloth\//, "")}`;
    // Dismissed is an answer: a newer model has another title (audit 2026-12-23: the card came back every day).
    if (store.findOpenProposal("runtime", title) || store.listProposals({ states: ["dismissed"], limit: 200 }).some((card) => card.source === "runtime" && card.title === title)) return newer;
    const parameters = { repo: newer.repo, file: newer.file, projector: newer.projector ?? null };
    const checked = await validatePlan([
      { operationId: "agents.model.download", parameters, why: "Download the newer model and check every byte." },
      { operationId: "agents.model.switch", parameters, why: "Use it for the next run; the model in use now stays on disk to switch back to." },
    ], { registry, role: "owner", secretEnvNamesFor });
    if (checked.steps.length) {
      store.createProposal({ source: "runtime", title, reason: `Unsloth published Qwen ${newer.version} at ${newer.parameters}B, newer than the model agents use now. Nothing changes until you approve both steps.`, steps: checked.steps, dropped: checked.dropped, forRole: "owner", expiresAt: new Date(now().getTime() + 30 * 86_400_000).toISOString() });
    }
    return newer;
  }

  return { runtimeState, noteRuntimeInstalled, useModel, checkForNewerModel };
}
