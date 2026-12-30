/**
 * How many backups of an app are kept, here and on the backup drive, and deleting the oldest (ADR-026).
 * The rules for what may go are in server/backup-limits.mjs.
 */
import { backupNamePattern } from "../app-backups.mjs";
import { backupPlaces, limitProblem } from "../backup-limits.mjs";
import { defineOperation } from "./registry.mjs";

const idField = { type: "string", pattern: /^[a-z0-9][a-z0-9-]{1,62}$/ };
const placeField = { type: "string", enum: [...backupPlaces] };
const limitField = (name) => ({ type: "number", optional: true, validate: (value) => limitProblem(name, value) });
/** `id`: one app's own limits, where a limit left out follows the one for all apps. Without it, the limits for all apps. */
const limitParameters = { fields: { id: { ...idField, optional: true }, server: limitField("server"), drive: limitField("drive"), warnGib: limitField("warnGib") } };

export function backupLimitOperations() {
  return [
    defineOperation({
      // operator (ADR-003): sizes of folders only root can read.
      id: "app.backups.usage", title: "Measure application backups", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 5 * 60_000,
      description: "How many backups of each app are on this server and on the backup drive, how much room they take, the limits set for them, and how soon the backup drive is full at the rate of the last two weeks.",
      run: (_parameters, { backupLimits }) => backupLimits.usage(),
    }),
    defineOperation({
      id: "app.backups.usage.last", title: "Read the last measurement of application backups", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 15_000,
      description: "What the last measurement of the application backups said, without reading the backup drive, which may be asleep.",
      run: async (_parameters, { backupLimits }) => ({ usage: await backupLimits.lastUsage() }),
    }),
    defineOperation({
      id: "app.backups.limits.preview", title: "Preview backup limits", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 10 * 60_000,
      description: "Which old backups these limits would delete now, per app and place, and how much room that frees.",
      parameters: limitParameters,
      run: (parameters, { backupLimits }) => backupLimits.previewLimits(parameters),
    }),
    defineOperation({
      // The owner's, as deleting one backup is: it goes on deleting after each copy to the drive.
      id: "app.backups.limits.set", title: "Limit how many backups are kept", risk: "medium", minimumRole: "owner", timeoutMs: 60 * 60_000,
      description: "Saves how many backups of each app, or of one app, stay on this server and on the backup drive, and the size above which BoxPilot warns, then deletes the oldest beyond the number now and after each backup or copy. The size only warns. The newest three backups of each app always stay, and so do those a machine snapshot restores from and those another server made. Copies on another computer or in the cloud are not touched.",
      parameters: limitParameters,
      run: (parameters, { backupLimits, progress }) => backupLimits.setLimits({ ...parameters, progress }),
    }),
    defineOperation({
      id: "app.backups.oldest", title: "List an application's oldest backups", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 5 * 60_000,
      description: "An app's backups on this server or on the backup drive, oldest first, each with its size and, when it may not be deleted, why.",
      parameters: { fields: { id: idField, place: placeField } },
      run: (parameters, { backupLimits }) => backupLimits.oldest(parameters),
    }),
    defineOperation({
      id: "app.backups.oldest.delete", title: "Delete an application's oldest backups", risk: "medium", minimumRole: "owner", timeoutMs: 60 * 60_000,
      description: "Deletes exactly the backups listed from this server or from the backup drive, each only if it may still go when the job runs. The newest three always stay, and so do those a machine snapshot restores from, those another server made, and on the drive those that are still on this server. This cannot be undone.",
      parameters: { fields: { id: idField, place: placeField, names: { type: "array", validate: (value) => (value.length >= 1 && value.length <= 1000 && value.every((name) => typeof name === "string" && backupNamePattern.test(name)) ? null : "must list 1 to 1000 backups by name") } } },
      run: (parameters, { backupLimits, progress }) => backupLimits.removeOldest({ ...parameters, progress }),
    }),
  ];
}
