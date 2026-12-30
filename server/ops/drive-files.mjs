import { defineOperation } from "./registry.mjs";
import { driveLabel, driveNamePattern, foldersInUse, itemsPerRequest, mountedDrive, nameProblem, partsOf, trashIdPattern, trashItemsPerRequest } from "../drive-files.mjs";
import { readDrive } from "../drive-files-read.mjs";

const minutes = (value) => value * 60_000;

/**
 * The files on a drive BoxPilot mounts (ADR-027). The reads run in the helper and are for operators,
 * since they list what is in every folder whoever owns it (ADR-003). Everything that changes a drive
 * is the owner's: deleting moves an item to the drive's own trash (medium), putting it back is one
 * click, and emptying the trash is the one step that cannot be undone, so it is high.
 */

const drive = { type: "string", maxLength: 38, pattern: driveNamePattern };
const folder = { type: "string", optional: true, maxLength: 4096, validate: (value) => { try { partsOf(value); return null; } catch (error) { return error.message; } } };
const names = { type: "array", validate: (value) => (value.length < 1 || value.length > itemsPerRequest ? `must name 1 to ${itemsPerRequest} items`
  : new Set(value).size !== value.length ? "must name each item once" : value.map(nameProblem).find(Boolean) ?? null) };
const ids = { type: "array", validate: (value) => (value.length >= 1 && value.length <= trashItemsPerRequest && value.every((id) => typeof id === "string" && trashIdPattern.test(id)) && new Set(value).size === value.length ? null : `must name 1 to ${trashItemsPerRequest} items in the trash`) };
const secondsAllowed = [5, 110];

export function driveFileOperations() {
  return [
    defineOperation({
      id: "storage.files.list", title: "Open a folder on a drive", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: minutes(3),
      description: "What one folder on a mounted drive holds: names, kinds, the size of each file, when each last changed, and which items are not deleted from here and why. Links are listed and not followed.",
      parameters: { fields: { drive, folder } },
      run: async (parameters, { apps, run }) => {
        const found = await mountedDrive(parameters.drive, { run });
        // Looking is fine without knowing what the apps use; deleting is not, and says so itself.
        const uses = await foldersInUse({ apps, run }).catch((error) => ({ unknown: error.message }));
        const known = Array.isArray(uses);
        return { ...(await readDrive(run, "list", { drive: found, folder: parameters.folder ?? "", uses: known ? uses : [] }, minutes(0.75))), usesUnknown: known ? null : uses.unknown };
      },
    }),
    defineOperation({
      id: "storage.files.measure", title: "Measure folders on a drive", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: minutes(4),
      description: "How much room the folders in one folder take, or the items named, counted for at most `seconds`. An item that takes longer has what was counted by then and finished false. For named items it also says why any of them is not deleted from here.",
      parameters: { fields: {
        drive, folder, names: { ...names, optional: true },
        seconds: { type: "number", optional: true, validate: (value) => (Number.isInteger(value) && value >= secondsAllowed[0] && value <= secondsAllowed[1] ? null : `must be a whole number from ${secondsAllowed[0]} to ${secondsAllowed[1]}`) },
      } },
      run: async (parameters, { apps, run }) => {
        const found = await mountedDrive(parameters.drive, { run });
        const uses = await foldersInUse({ apps, run }).catch((error) => ({ unknown: error.message }));
        const known = Array.isArray(uses);
        const seconds = parameters.seconds ?? 20;
        return { ...(await readDrive(run, "measure", { drive: found, folder: parameters.folder ?? "", names: parameters.names ?? null, seconds, uses: known ? uses : [] }, (seconds + 20) * 1000)), usesUnknown: known ? null : uses.unknown };
      },
    }),
    defineOperation({
      id: "storage.files.trash.list", title: "Read a drive's trash", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: minutes(2),
      description: "The items deleted from a drive that are still in its trash folder: where each was, when it was deleted and how much room it takes.",
      parameters: { fields: { drive } },
      run: async (parameters, { run }) => readDrive(run, "trash", { drive: await mountedDrive(parameters.drive, { run }) }, minutes(0.75)),
    }),
    defineOperation({
      id: "storage.files.trash", title: "Delete files from a drive", risk: "medium", minimumRole: "owner", timeoutMs: minutes(5),
      description: "Moves files and folders from one folder on a mounted drive to the trash on the same drive. The room they take is free only after storage.files.trash.empty; until then storage.files.restore puts them back. Refused for a folder an app, a virtual machine or a network share uses, for BoxPilot's own backups, and when the drive is not mounted.",
      parameters: { fields: { drive, folder, names } },
      run: async (parameters, { apps, run, runUnit, jobLog }) => {
        const uses = await foldersInUse({ apps, run });
        return runUnit.runTask("storage.files.trash", { drive: parameters.drive, folder: parameters.folder ?? "", names: parameters.names, uses }, { timeoutMs: minutes(3.5), logPath: jobLog?.path ?? null });
      },
    }),
    defineOperation({
      // Low, since it is the undo: nothing on the drive is replaced or removed by it.
      id: "storage.files.restore", title: "Put deleted files back", risk: "low", minimumRole: "owner", timeoutMs: minutes(5),
      description: "Moves items from a drive's trash back to the folders they were in. An item whose old place has another item with its name stays in the trash.",
      parameters: { fields: { drive, ids } },
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("storage.files.restore", { drive: parameters.drive, ids: parameters.ids }, { timeoutMs: minutes(3.5), logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      id: "storage.files.trash.empty", title: "Empty a drive's trash", risk: "high", minimumRole: "owner", timeoutMs: minutes(120), confirm: (parameters) => driveLabel(parameters.drive),
      description: "Deletes the named items in a drive's trash for good, which frees the room they take. It cannot be undone. A large folder on a network drive can take hours: it stops itself after two, and emptying the trash again goes on with the rest.",
      parameters: { fields: { drive, ids } },
      run: (parameters, { runUnit, jobLog }) => {
        // The task ends itself inside its limit, so a long deletion reports what it did.
        const timeoutMs = minutes(118);
        return runUnit.runTask("storage.files.trash.empty", { drive: parameters.drive, ids: parameters.ids, budgetMs: timeoutMs - minutes(2) }, { timeoutMs, logPath: jobLog?.path ?? null });
      },
    }),
  ];
}
