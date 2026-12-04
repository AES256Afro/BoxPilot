import { chmod, chown, lstat } from "node:fs/promises";

/*
 * Who may open the root helper's socket (M62). Its group is boxpilot, and so is the model gateway's
 * and the storage scan's: at 0660 a process in that group that is not the web service could ask
 * root for anything, and only the gateway's InaccessiblePaths= kept it out. Owned by the web
 * service's own account at 0600, the group no longer counts; root's own callers (the upgrade, the
 * console, the storage scan) pass any mode.
 *
 * The web service's account is read from the owner of its state folder (/var/lib/boxpilot, its home):
 * only root can give that folder away, and the folder is not one the web service can swap for a link,
 * since it sits in /var/lib. A folder root owns (a development checkout, a CI box) keeps 0660.
 */

/**
 * @param {string} socketPath
 * @param {{ stateDirectory: string, fs?: { chmod: typeof chmod, chown: typeof chown, lstat: typeof lstat } }} options
 * @returns {Promise<{ mode: number, uid: number | null }>}
 */
export async function closeHelperSocket(socketPath, { stateDirectory, fs = { chmod, chown, lstat } }) {
  const folder = await fs.lstat(stateDirectory).catch(() => null);
  if (folder?.isDirectory() && folder.uid !== 0) {
    // chown before chmod: the socket starts at 0700 (UMask=0077), so neither step opens it wider.
    await fs.chown(socketPath, folder.uid, folder.gid);
    await fs.chmod(socketPath, 0o600);
    return { mode: 0o600, uid: folder.uid };
  }
  await fs.chmod(socketPath, 0o660);
  return { mode: 0o660, uid: null };
}
