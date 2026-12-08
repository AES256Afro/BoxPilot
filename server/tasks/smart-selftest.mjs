import { access } from "node:fs/promises";
import { fixedRun } from "../exec.mjs";

/**
 * Ask disks to test themselves (M64): `smartctl -t short|long`, as root. The test runs inside the
 * drive's own firmware after smartctl returns, so this only starts it; the next storage scan reads
 * the result from the drive's self-test log (scripts/boxpilot-storage-scan.mjs, parseSelfTest).
 * Nothing is written to the disk's data: a self-test reads, and the drive keeps serving meanwhile.
 *
 * The disk is named by its kernel path or as "all", which a weekly schedule uses: a /dev/sdX name
 * moves between boots, and a schedule that named one would test whatever disk had it next.
 */

const binaries = { smartctl: "/usr/sbin/smartctl", lsblk: "/usr/bin/lsblk" };
export const selfTestDevicePattern = /^\/dev\/(?:sd[a-z]{1,2}|vd[a-z]{1,2}|xvd[a-z]{1,2}|nvme\d{1,2}n\d{1,2}|mmcblk\d{1,2})$/;
const kinds = new Set(["short", "long"]);

/** The whole disks lsblk lists, with how each is attached. */
async function listDisks(run) {
  const listed = await run(binaries.lsblk, ["--json", "--paths", "--nodeps", "--output", "NAME,TYPE,TRAN"], { timeout: 15_000 });
  if (!listed.ok) throw new Error(`Could not list the disks: ${listed.stderr || "lsblk failed"}`);
  let parsed;
  try { parsed = JSON.parse(listed.stdout); } catch { throw new Error("lsblk's list of disks could not be read"); }
  return (Array.isArray(parsed?.blockdevices) ? parsed.blockdevices : [])
    .filter((device) => device?.type === "disk" && typeof device.name === "string" && selfTestDevicePattern.test(device.name))
    .map((device) => ({ device: device.name, usb: device.tran === "usb" }));
}

/** smartctl's own words for why a test did not start, from its last lines. */
const reasonFrom = (output) => String(output ?? "").split("\n").map((line) => line.trim()).filter(Boolean).filter((line) => !/^(smartctl \d|Copyright|=== START)/.test(line)).slice(-2).join(" ") || "smartctl failed";

/**
 * @param {{ device?: unknown, kind?: unknown }} parameters
 * @param {{ run?: typeof fixedRun, log?: ((line: string, stream?: string) => void) | null, hasSmartctl?: () => Promise<boolean> }} [dependencies]
 */
export async function smartSelfTest({ device, kind } = {}, { run = fixedRun, log = null, hasSmartctl = () => access(binaries.smartctl).then(() => true, () => false) } = {}) {
  if (typeof kind !== "string" || !kinds.has(kind)) throw new Error("A self-test is short or long");
  if (device !== "all" && (typeof device !== "string" || !selfTestDevicePattern.test(device))) throw new Error("Name a whole disk, such as /dev/sda, or all of them");
  if (!await hasSmartctl()) throw new Error("smartmontools is not installed. Install it from Setup, then try again");
  const disks = await listDisks(run);
  const chosen = device === "all" ? disks : disks.filter((disk) => disk.device === device);
  if (!chosen.length) throw new Error(device === "all" ? "This server lists no disks to test" : `${device} is not a disk on this server now`);

  const started = []; const running = []; const failed = [];
  for (const disk of chosen) {
    // A USB enclosure passes SMART commands through only when asked in SAT form, as the scan reads it.
    const args = ["-t", kind, ...(disk.usb ? ["-d", "sat"] : []), disk.device];
    const result = await run(binaries.smartctl, args, { timeout: 60_000 });
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (/self-test.*(in progress|already)|without aborting current test/i.test(output)) { running.push(disk.device); continue; }
    if (!result.ok) { failed.push({ device: disk.device, reason: reasonFrom(output) }); continue; }
    const minutes = Number(/Please wait (\d+) minutes/i.exec(output)?.[1]);
    started.push({ device: disk.device, minutes: Number.isFinite(minutes) ? minutes : null });
  }
  for (const entry of started) log?.(`Started a ${kind} self-test on ${entry.device}${entry.minutes ? `; it takes about ${entry.minutes} minutes` : ""}`, "stdout");
  for (const entry of running) log?.(`${entry} is already testing itself; left to finish`, "stdout");
  for (const entry of failed) log?.(`${entry.device} did not start a self-test: ${entry.reason}`, "stderr");
  if (!started.length && !running.length) throw new Error(`No disk started a self-test: ${failed.map((entry) => `${entry.device}: ${entry.reason}`).join("; ")}`);
  return { kind, started, running, failed };
}
