/**
 * One look at a drive (ADR-027), in a process of its own: list a folder, measure items or read the
 * trash. A NAS that stops answering half-way holds every file access under way until it is back, and
 * Node has four threads for all of them: in the helper itself that would stop every other operation
 * too. The helper starts this script, waits a limited time and ends it (readDrive).
 *
 * The request is JSON on standard input, the answer JSON on standard output.
 */
import { fileURLToPath } from "node:url";
import { goneCodes, listFolder, listTrash, measureItems } from "./drive-files.mjs";

const reads = {
  list: ({ drive, folder, uses }) => listFolder(drive, folder, { uses }),
  measure: ({ drive, folder, names, seconds, uses }) => measureItems(drive, { folder, names, seconds }, { uses }),
  trash: ({ drive }) => listTrash(drive),
};

/** What went wrong, for the person looking: the filesystem's own answer names a path that means nothing to them. */
function problemWords(error, drive) {
  if (goneCodes.has(error?.code)) return `${drive.mountpoint} stopped answering. Check that the drive or the NAS is on, then try again`;
  if (error?.code === "EACCES" || error?.code === "EPERM") return "The drive did not let this server open the folder";
  return error?.syscall ? `The drive could not be read (${error.code})` : error?.message ?? "The drive could not be read";
}

/**
 * @param {Function} run
 * @param {keyof typeof reads} read
 * @param {{ drive: any, folder?: string, names?: string[] | null, seconds?: number, uses?: any[] }} request
 * @param {number} timeout
 */
export async function readDrive(run, read, request, timeout) {
  const answered = await run(process.execPath, [fileURLToPath(import.meta.url)], { input: JSON.stringify({ read, ...request }), timeout, maxBuffer: 16 * 1024 * 1024 });
  if (answered.timedOut) throw new Error(`${request.drive.mountpoint} did not answer in time. Check that the drive or the NAS is on, then try again`);
  let answer = null;
  try { answer = JSON.parse(answered.stdout); } catch { /* it ended without an answer */ }
  if (answer?.problem) throw new Error(answer.problem);
  if (!answer?.result) throw new Error(`${request.drive.mountpoint} could not be read: ${String(answered.stderr ?? "").split("\n").filter(Boolean).slice(-1).join("") || "the reading process ended without an answer"}`);
  return answer.result;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const answer = await reads[request.read](request).then((result) => ({ result }), (error) => ({ problem: problemWords(error, request.drive) }));
  // Ended here, not left to end by itself: a file access that never returns would keep it open.
  process.stdout.write(JSON.stringify(answer), () => process.exit(0));
}
