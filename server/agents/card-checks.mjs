/**
 * What an agent's plan is held to before it becomes a card, over the registry's own check of each
 * step (server/assistant/plan.mjs). Three things the first months of cards showed (audit 2026-12-23):
 *
 * - A plan is its order. "Copy the drive, unmount it, erase it" with the first two steps refused was
 *   saved as "erase it": the plan now ends before the first step that is left out.
 * - A step names something here. "Restart bp-pi-hole" stood for a week, for an app called pi-hole.
 * - What takes a typed confirmation is proposed only when a person asked.
 *
 * And two more (audit 2026-12-27):
 *
 * - The card is titled by what its steps do, not by what the model called the plan: "Backup <a drive>
 *   to off-server copy" stood for two weeks over backup.sync, which copies no such drive, and every
 *   morning's digest told the owner to approve it.
 * - An app the owner stopped is not started again unless a person asks.
 */
import { validatePlan } from "../assistant/plan.mjs";
import { confirmTextFor } from "../ops/registry.mjs";

/** The operations that act on an app installed here, by its id. Installing and restoring one are not. */
const onInstalledApp = new Set([
  "app.action", "app.backup", "app.compose.edit", "app.data.move", "app.exposure.set", "app.model.pull", "app.model.remove", "app.password.set",
  "app.reconfigure", "app.rollback", "app.serve.set", "app.uninstall", "app.update", "app.update.hold", "app.update.skip",
]);

/** @typedef {{ apps: string[] | null, units: string[] | null, nameable?: "*" | string[], stopped?: Record<string, { at?: string | null }> }} NamesHere the installed apps and the services, null when unread; `nameable`: the apps the agent may be told of; `stopped`: the apps not running because the owner stopped them. */

/** The parameters that say what a step acts on, the one that names it best first. */
const targetFields = ["id", "name", "unit", "target", "device", "mountpoint", "domain", "source", "path", "tag", "username", "hostname", "share", "address", "mac", "timezone", "locale", "ids", "names", "packages"];
/** @param {any} parameters */
function targetOf(parameters) {
  if (typeof parameters?.from === "string" && typeof parameters.to === "string") return `${parameters.from} to ${parameters.to}`;
  for (const field of targetFields) {
    const value = parameters?.[field];
    if (typeof value === "string" && value) return value;
    if (Array.isArray(value) && value.length && value.every((entry) => typeof entry === "string")) return value.length > 3 ? `${value.slice(0, 3).join(", ")} and ${value.length - 3} more` : value.join(", ");
  }
  if (typeof parameters?.enabled === "boolean") return parameters.enabled ? "on" : "off";
  return null;
}

/**
 * What one checked step does, in the operation's own words and the name of what it acts on. An
 * operation that does one of several things is said by the one this step does: "Restart jellyfin",
 * not "Start, stop, pause, or restart application".
 * @param {any} operation @param {{ parameters?: any }} step
 */
function stepWords(operation, { parameters }) {
  const typed = operation.risk === "high" ? confirmTextFor(operation, parameters) : null;
  const target = typed ?? targetOf(parameters);
  const actions = operation.parameters?.fields?.action?.enum;
  if (!typed && target && Array.isArray(actions) && actions.includes(parameters?.action) && /^(start|stop|restart|pause|unpause|reload|enable|disable)$/.test(parameters.action)) {
    return `${parameters.action[0].toUpperCase()}${parameters.action.slice(1)} ${target}`;
  }
  return target ? `${operation.title}: ${target}` : operation.title;
}

/**
 * A plan's title: what its steps do, in their order. Two are named in full; more are counted.
 * @param {any[]} steps checked steps @param {any} registry
 */
function planTitle(steps, registry) {
  const words = steps.map((step) => stepWords(registry.get(step.operationId), step));
  return words.length > 3 ? `${words.slice(0, 2).join("; then ")}; then ${words.length - 2} more steps` : words.join("; then ");
}

/** @param {string[]} names @param {"*" | string[]} [nameable] */
const listed = (names, nameable = "*") => names.filter((name) => !Array.isArray(nameable) || nameable.includes(name)).slice(0, 30).join(", ");

/**
 * A step with an app's container name (bp-<id>) read as the app, or the reason it names nothing here.
 * `apps` and `units` are the names on this server, or null when they could not be read: then the step
 * is let through, and the operation itself refuses what is not there.
 * @param {any} step @param {NamesHere} here @param {boolean} asked
 */
function resolveTarget(step, { apps, units, nameable, stopped = {} }, asked) {
  const parameters = step?.parameters;
  if (!parameters || typeof parameters !== "object") return { step };
  const known = (id) => (apps.includes(id) ? id : typeof id === "string" && apps.includes(id.replace(/^bp-/, "")) ? id.replace(/^bp-/, "") : null);
  if (apps && onInstalledApp.has(step.operationId) && typeof parameters.id === "string") {
    const id = known(parameters.id);
    if (!asked && id && step.operationId === "app.action" && ["start", "restart"].includes(parameters.action) && Object.hasOwn(stopped, id)) {
      const at = stopped[id]?.at;
      return { problem: `the owner stopped ${id}${at ? ` on ${String(at).slice(0, 10)}` : ""}, so it is started only when a person asks; it is not a fault` };
    }
    return id ? { step: { ...step, parameters: { ...parameters, id } } } : { problem: `no app called "${parameters.id.slice(0, 64)}" is installed here; the installed apps are ${listed(apps, nameable) || "none"}` };
  }
  if (step.operationId === "service.action" && typeof parameters.unit === "string") {
    const app = apps ? known(parameters.unit.replace(/\.service$/, "")) : null;
    if (units && !units.includes(parameters.unit) && /\.(service|timer)$/.test(parameters.unit)) {
      return { problem: app ? `${parameters.unit.slice(0, 80)} is not a service here: ${app} is a BoxPilot app, which app.action restarts with the id "${app}"` : `this server has no service called ${parameters.unit.slice(0, 80)}` };
    }
  }
  return { step };
}

/**
 * The steps that may stand on the card, those left out with why, and the card's title: what the
 * standing steps do ("" when none stands).
 *
 * @param {unknown} steps as the model wrote them
 * @param {{
 *   registry: any, role: string, allowed: "*" | string[], asked: boolean,
 *   secretEnvNamesFor?: any, here: NamesHere,
 * }} options `asked`: a person asked for this run; a schedule or an event did not.
 */
export async function checkPlan(steps, { registry, role, allowed, asked, secretEnvNamesFor = null, here }) {
  // An app an earlier step installs or restores is there for the steps after it.
  const coming = [];
  const resolved = (Array.isArray(steps) ? steps : []).map((step) => {
    const operationId = typeof step?.operationId === "string" ? step.operationId.slice(0, 120) : null;
    if (allowed !== "*" && !allowed.includes(operationId)) return { operationId, problem: "not on this agent's list of operations it may propose" };
    const target = resolveTarget(step, { ...here, apps: here.apps && [...here.apps, ...coming] }, asked);
    if (operationId?.startsWith("app.") && !onInstalledApp.has(operationId) && typeof step?.parameters?.id === "string") coming.push(step.parameters.id);
    if (target.problem) return { operationId, problem: target.problem };
    const operation = asked ? null : registry.get(operationId);
    if (operation?.risk === "high" && confirmTextFor(operation, target.step.parameters)) return { operationId, problem: `${operation.title} takes a typed confirmation, so it is proposed only when a person asks for it; say in your answer what you found` };
    return { operationId, step: target.step };
  });
  const firstRefused = resolved.findIndex((entry) => entry.problem);
  const before = firstRefused < 0 ? resolved : resolved.slice(0, firstRefused);
  const checked = await validatePlan(before.map((entry) => entry.step), { registry, role, secretEnvNamesFor });
  // A step said twice is not a step missing: only the others end the plan.
  const gone = checked.dropped.filter((entry) => !/^It repeats step \d+$/.test(entry.reason));
  const end = Math.min(...gone.map((entry) => entry.index), firstRefused < 0 ? resolved.length : firstRefused);
  const left = new Map(checked.dropped.map((entry) => [entry.index, entry]));
  const kept = before.map((_entry, index) => index).filter((index) => !left.has(index));
  const dropped = resolved.flatMap(({ operationId, problem }, index) => {
    if (left.has(index)) return [left.get(index)];
    if (problem) return [{ index, operationId, reason: problem }];
    return index > end ? [{ index, operationId, reason: `it comes after step ${end + 1}, which was left out` }] : [];
  });
  const standing = checked.steps.filter((_step, position) => kept[position] < end);
  return { steps: standing, dropped, title: planTitle(standing, registry) };
}
