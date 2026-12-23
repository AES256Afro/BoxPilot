/**
 * What an agent's plan is held to before it becomes a card, over the registry's own check of each
 * step (server/assistant/plan.mjs). Three things the first months of cards showed (audit 2026-12-23):
 *
 * - A plan is its order. "Copy the drive, unmount it, erase it" with the first two steps refused was
 *   saved as "erase it": the plan now ends before the first step that is left out.
 * - A step names something here. "Restart bp-pi-hole" stood for a week, for an app called pi-hole.
 * - What takes a typed confirmation is proposed only when a person asked, and its card is titled by
 *   what it does ("Erase and format a disk: /dev/sdb"), not by what the model called the plan.
 */
import { validatePlan } from "../assistant/plan.mjs";
import { confirmTextFor } from "../ops/registry.mjs";

/** The operations that act on an app installed here, by its id. Installing and restoring one are not. */
const onInstalledApp = new Set([
  "app.action", "app.backup", "app.compose.edit", "app.data.move", "app.exposure.set", "app.model.pull", "app.model.remove", "app.password.set",
  "app.reconfigure", "app.rollback", "app.serve.set", "app.uninstall", "app.update", "app.update.hold", "app.update.skip",
]);

/** @typedef {{ apps: string[] | null, units: string[] | null, nameable?: "*" | string[] }} NamesHere the installed apps and the services, null when unread; `nameable`: the apps the agent may be told of. */

/** @param {string[]} names @param {"*" | string[]} [nameable] */
const listed = (names, nameable = "*") => names.filter((name) => !Array.isArray(nameable) || nameable.includes(name)).slice(0, 30).join(", ");

/**
 * A step with an app's container name (bp-<id>) read as the app, or the reason it names nothing here.
 * `apps` and `units` are the names on this server, or null when they could not be read: then the step
 * is let through, and the operation itself refuses what is not there.
 * @param {any} step @param {NamesHere} here
 */
function resolveTarget(step, { apps, units, nameable }) {
  const parameters = step?.parameters;
  if (!parameters || typeof parameters !== "object") return { step };
  const known = (id) => (apps.includes(id) ? id : typeof id === "string" && apps.includes(id.replace(/^bp-/, "")) ? id.replace(/^bp-/, "") : null);
  if (apps && onInstalledApp.has(step.operationId) && typeof parameters.id === "string") {
    const id = known(parameters.id);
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
 * The steps that may stand on the card, those left out with why, and the card's title.
 *
 * @param {unknown} steps as the model wrote them
 * @param {{
 *   registry: any, role: string, title: string, allowed: "*" | string[], asked: boolean,
 *   secretEnvNamesFor?: any, here: NamesHere,
 * }} options `asked`: a person asked for this run; a schedule or an event did not.
 */
export async function checkPlan(steps, { registry, role, title, allowed, asked, secretEnvNamesFor = null, here }) {
  // An app an earlier step installs or restores is there for the steps after it.
  const coming = [];
  const resolved = (Array.isArray(steps) ? steps : []).map((step) => {
    const operationId = typeof step?.operationId === "string" ? step.operationId.slice(0, 120) : null;
    if (allowed !== "*" && !allowed.includes(operationId)) return { operationId, problem: "not on this agent's list of operations it may propose" };
    const target = resolveTarget(step, { ...here, apps: here.apps && [...here.apps, ...coming] });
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
  const erases = standing.map((step) => ({ step, text: step.risk === "high" ? confirmTextFor(registry.get(step.operationId), step.parameters) : null })).filter((entry) => entry.text);
  return { steps: standing, dropped, title: erases.length ? erases.map(({ step, text }) => `${step.title}: ${text}`).join("; then ") : title, retitled: erases.length > 0 };
}
