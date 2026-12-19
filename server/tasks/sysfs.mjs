import { writeFile } from "node:fs/promises";

/**
 * Write one kernel setting under /sys, such as a disk's cache_type. The kernel acts on the write
 * and keeps nothing on disk, so it takes a write in place: writeFileDurably's temporary file and
 * rename is refused there. Anything outside /sys is refused here, which is what keeps this the one
 * root task module allowed a plain write (server/durable-file.test.mjs).
 * @param {string} file
 * @param {string} value
 * @returns {Promise<boolean>} false when the path is not under /sys or the kernel refused the value
 */
export async function writeKernelSetting(file, value) {
  if (!/^\/sys\/[^\0]+$/.test(String(file)) || String(file).split("/").includes("..")) return false;
  return writeFile(file, value).then(() => true, () => false);
}
