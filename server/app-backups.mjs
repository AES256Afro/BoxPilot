/**
 * App backup and restore (helper side, runs as root), for the generic deployer (app-helper.mjs):
 * backing an app up and the checkpoint taken before a change, putting right a backup a power cut
 * interrupted, listing, rehearsing, reviewing and deleting backups, and restoring a whole backup or
 * one path from it. Archives live in <backupRoot>/<id>/<stamp>.tar.gz beside a <stamp>.json.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, lchown, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, unlink } from "node:fs/promises";
import { assertArchiveFits } from "./archive-expansion.mjs";
import path from "node:path";
import YAML from "yaml";
import { readFileWithoutFollowing, replaceFileWithoutFollowing, writeFileDurably } from "./durable-file.mjs";
import { deployedImages } from "./catalog/compose.mjs";
import { isDeniedHostPath, keepsBackupData, longestStopBudgetMs, resolveValues, sanitizeStoredValues, stopBudgetMs } from "./catalog/schema.mjs";
import { keepTimeout } from "./timeouts.mjs";
import { copyArchiveIn, snapshotBackupReferences } from "./machine-snapshot-helper.mjs";
import { backupMountpoint } from "./backup-mount.mjs";
import { appFolderMounts, composeFindingsText, composeSha256, powerfulComposeSettings, sameCompose } from "./catalog/compose-review.mjs";
import { imageRepository } from "./catalog/image-reference.mjs";
import { readArchiveMembers } from "./archive-members.mjs";
import { homepageSyncFile } from "./app-homepage.mjs";
import { isAnotherServers, recordedServer, serverForRecord, serverIdentity, serverWords } from "./server-identity.mjs";

/**
 * The limits one app backup runs within, and so a checkpoint's: stopping the app, writing the
 * archive, starting it again. An operation that takes a checkpoint before its change budgets the
 * ceiling on top of its own steps (ops/apps.mjs), or the checkpoint alone could outlast the job.
 * `stop` is the least an app is given: one whose manifest sets a stop grace period gets that and a
 * margin (stopBudgetMs), and the ceiling counts the longest a manifest may ask for.
 */
const backupLimitsMs = Object.freeze({ stop: 2 * 60_000, archive: 60 * 60_000, start: 3 * 60_000 });
export const checkpointCeilingMs = Math.max(backupLimitsMs.stop, longestStopBudgetMs) + backupLimitsMs.archive + backupLimitsMs.start;

export const backupNamePattern = /^\d{8}T\d{6}Z\.tar\.gz$/;
/** Pre-change checkpoints kept per app, counted separately from the owner's own backups. */
export const checkpointKeep = 5;
/** The version of an app backup's record (`<stamp>.json`) this release writes: 2 since M91 (backup()). */
const appBackupRecordVersion = 2;
/** What a backup in progress leaves in the app's folder, saying what it stopped (see backup). */
const backupMarkerFile = ".boxpilot-backup-in-progress.json";
/**
 * The files BoxPilot itself writes, as root, at the top of an app's folder, and the temporary names
 * they are written under. A backup is unpacked into that folder, so a restore must never bring back a
 * symbolic link at any of these names (see linksWhereBoxPilotWrites): the next write would follow it.
 */
const projectFileNames = Object.freeze([".env", "compose.yaml", "boxpilot.json", homepageSyncFile]);
const scratchFileNames = Object.freeze([...projectFileNames.map((name) => `${name}.tmp`), backupMarkerFile, `${backupMarkerFile}.tmp`]);

async function sha256File(target) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * The host devices a compose file hands its services (`/dev/ttyUSB0:/dev/ttyUSB0`), host side only.
 * Empty for a file that names none or does not parse.
 */
function composeDevices(composeText) {
  let parsed = null;
  try { parsed = YAML.parse(String(composeText ?? "")); } catch { return []; }
  const devices = new Set();
  for (const service of Object.values(parsed?.services && typeof parsed.services === "object" ? parsed.services : {})) {
    for (const entry of Array.isArray(service?.devices) ? service.devices : []) {
      const host = typeof entry === "string" ? entry.split(":")[0] : entry?.source;
      if (typeof host === "string" && host.startsWith("/dev/")) devices.add(host);
    }
  }
  return [...devices];
}

/**
 * The app backup and restore operations, sharing the deployer's own steps rather than copies of
 * them: `compose`, `waitHealthy`, `assertPortsFree` and `renderProject` are the ones install and
 * update use, so a restore starts an app exactly as a deploy does.
 *
 * @param {{
 *   root: string,
 *   backupRoot: string,
 *   machineSnapshotRoot: string,
 *   tarBinary: string,
 *   runCommand: typeof import("./exec.mjs").fixedRun,
 *   catalog: ReturnType<typeof import("./catalog/index.mjs").createCatalogService>,
 *   wait: (ms: number) => Promise<unknown>,
 *   clock: () => Date,
 *   realpathOf: (target: string) => Promise<string>,
 *   freeBytesOf: (directory: string) => Promise<number>,
 *   restoreReserveBytes: number,
 *   idPattern: RegExp,
 *   dirFor: (id: string) => string,
 *   presentIds: () => Promise<Set<string> | null>,
 *   readState: (id: string) => Promise<any>,
 *   ensureManifest: (id: string) => Promise<any>,
 *   containerStatus: (id: string) => Promise<any>,
 *   compose: (id: string, args: string[], options?: { progress?: ((line: string, stream: string) => void) | null, timeout?: number }) => ReturnType<typeof import("./exec.mjs").fixedRun>,
 *   waitHealthy: (manifest: any, progress?: ((line: string, stream: string) => void) | null) => Promise<any>,
 *   assertPortsFree: (manifest: any, composeText: string, options?: { progress?: ((line: string, stream: string) => void) | null, refused?: string }) => Promise<{ warnings: string[] }>,
 *   renderProject: (manifest: any, values: any, options?: { existingEnv?: Record<string, string>, devices?: string[] | null }) => Promise<ReturnType<typeof import("./catalog/compose.mjs").renderCompose>>,
 *   readProjectFiles: (id: string) => Promise<{ compose: string | null, env: string | null }>,
 *   withSavedSecrets: (manifest: any, raw: any, existingEnv: Record<string, string>) => any,
 *   redact: (value: unknown) => string,
 *   parseEnvFile: (text: unknown) => Record<string, string>,
 *   resolveExisting: (target: string, options?: { realpath?: (target: string) => Promise<string> }) => Promise<string>,
 *   identity?: () => Promise<{ id: string, name: string }>,
 * }} dependencies `root` is the resolved catalog root; the rest are createAppHelper's own options and steps.
 */
/**
 * An image a backup or a saved boxpilot.json names, kept only when it is the catalog's own image for
 * that service at another tag or digest. Those files can come from a drive or a mirror someone else
 * writes, and whatever they name runs with everything the catalog grants the app (the Docker socket,
 * host networking, devices): a different repository is never taken from them.
 */
/**
 * The shape a pinned reference may take: repository (with an optional registry port), an optional
 * tag, an optional sha256 digest. Nothing else: the reference is written into compose.yaml as is,
 * and Compose would expand a `${…}` in it from the app's .env, sending a secret to the registry
 * in the pull. The repository check alone looked only at what comes before an `@`.
 */
const pinnableReference = /^[a-z0-9][a-z0-9._-]*(?::[0-9]{1,5})?(?:\/[a-z0-9][a-z0-9._-]*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;

export function catalogImagePin(candidate, catalogReference, formerRepositories = []) {
  if (typeof candidate !== "string" || !pinnableReference.test(candidate)) return null;
  // The catalog's repository, or one it says the app moved from (image.formerRepositories): a backup
  // or rollback from before the move names the old one and is still the catalog's image.
  const accepted = new Set([catalogReference, ...(Array.isArray(formerRepositories) ? formerRepositories : [])].map(imageRepository));
  return accepted.has(imageRepository(candidate)) ? candidate : null;
}

export function createAppBackups({ root, backupRoot, machineSnapshotRoot, tarBinary, runCommand, catalog, wait, clock, realpathOf, freeBytesOf, restoreReserveBytes, idPattern, dirFor, presentIds, readState, ensureManifest, containerStatus, compose, waitHealthy, assertPortsFree, renderProject, readProjectFiles, withSavedSecrets, redact, parseEnvFile, resolveExisting, identity = serverIdentity }) {
  const backupDirFor = (id) => path.join(path.resolve(backupRoot), id);
  /**
   * Where the backup drive's mirror keeps an app's archives (machine-snapshot-helper sync): what the
   * Backups tab lists beside this server's own, and where an app's restore copies one in from.
   */
  const mirrorBackupRoot = path.join(path.resolve(process.env.BOXPILOT_BACKUP_SYNC_MOUNT ?? process.env.BOXPILOT_CONTROLLER_BACKUP_MOUNT ?? backupMountpoint), "boxpilot-local-mirror", "application-backups");
  const mirrorDirFor = (id) => path.join(mirrorBackupRoot, id);

  /** Where a backup in progress says what it stopped and what it is writing (see backup). */
  const interruptedBackupMarker = (id) => path.join(dirFor(id), backupMarkerFile);
  /** Flush a file's data to disk before it is renamed into place. */
  async function syncFile(file) {
    const handle = await open(file, "r+");
    try { await handle.sync(); } finally { await handle.close(); }
  }

  /**
   * Backups a power cut or a restart cut off: each app whose marker is still there, with what the
   * backup had stopped and the archive it was writing. Read when the helper starts, before it takes
   * a request; a marker that cannot be read says nothing it could act on and is left alone.
   */
  async function interruptedBackups() {
    const ids = await presentIds();
    const found = [];
    for (const id of [...ids ?? []].filter((entry) => idPattern.test(entry)).sort()) {
      const text = await readFileWithoutFollowing(interruptedBackupMarker(id)).catch(() => null);
      if (text === null) continue;
      let marker = null;
      try { marker = JSON.parse(text); } catch { marker = null; }
      if (marker && typeof marker === "object") found.push({ id, restart: marker.restart === true, partial: typeof marker.partial === "string" ? marker.partial : null, startedAt: marker.startedAt ?? null });
    }
    return found;
  }

  /**
   * Put right what an interrupted backup left: its half-written archive is removed, and an app it
   * had stopped is started again. Docker never starts a container stopped by hand, whatever its
   * restart policy, so after a power cut during the nightly backup the app stayed down until
   * someone noticed. The caller has waited for Docker first (waitForDocker); the start is still
   * tried a few times. A marker gone by now was settled by a backup that ran meanwhile, which
   * started the app again or left it as the owner had it: nothing is done.
   */
  async function resumeInterruptedBackup({ id, restart, partial }, { attempts = 3, delayMs = 5_000 } = {}) {
    if (!(await stat(interruptedBackupMarker(id)).then(() => true, () => false))) return { id, removedPartial: false, restarted: false, settled: true };
    let removedPartial = false;
    if (partial && /^\d{8}T\d{6}Z\.tar\.gz\.partial$/.test(partial)) {
      const file = path.join(backupDirFor(id), partial);
      removedPartial = await stat(file).then(() => rm(file, { force: true }).then(() => true), () => false);
    }
    let started = false;
    let error = null;
    for (let attempt = 1; restart && !started && attempt <= attempts; attempt += 1) {
      const result = await compose(id, ["start"], { timeout: 180_000 });
      if (result.ok) started = true;
      else {
        error = redact(result.stderr).split("\n").filter(Boolean).slice(-2).join(" ") || "docker compose start failed";
        if (attempt < attempts) await wait(delayMs);
      }
    }
    if (!restart || started) await rm(interruptedBackupMarker(id), { force: true });
    return { id, removedPartial, restarted: started, ...(restart && !started ? { error } : {}) };
  }

  /**
   * Back up several apps in one job (M35: Repair's "Back up now" for every app that has gone without
   * one). Each is backed up exactly as app.backup does it, one after another so only one app is
   * stopped at a time; one that fails does not stop the others, and the job fails at the end naming
   * it, with the others' backups kept.
   */
  /** @param {{ ids: string[], keep?: number, keepFor?: ((id: string) => Promise<number>) | null }} request `keepFor` says how many each app keeps, where they differ. @param {{ progress?: ((line: string, stream: string) => void) | null }} [deps] */
  async function backupMany({ ids, keep = 5, keepFor = null }, { progress = null } = {}) {
    const done = []; const failed = [];
    for (const id of ids) {
      progress?.(`── ${id} ──`, "stdout");
      try {
        const result = await backup({ id, keep: keepFor ? await keepFor(id) : keep }, { progress });
        done.push({ id, artifact: result.artifact, sizeBytes: result.sizeBytes });
      } catch (error) {
        failed.push({ id, error: error.message });
        progress?.(`${id}: ${error.message}`, "stderr");
      }
    }
    if (failed.length) throw new Error(`${failed.map((entry) => `${entry.id}: ${entry.error}`).join("; ")}${done.length ? `. ${done.map((entry) => entry.id).join(", ")} ${done.length === 1 ? "was" : "were"} backed up.` : ""}`);
    return { backedUp: true, apps: done };
  }

  /**
   * Pre-change checkpoint (M6.7): an ordinary app backup taken right before an update, a
   * settings change, or a compose edit, so the change can be undone from the card's Restore.
   * Only managed volumes flagged for backup are archived (config-sized, not media libraries).
   *
   * Checkpoints are tagged and pruned only against each other. Pruning them with the owner's
   * backups meant a handful of settings tweaks replaced every good nightly with copies of a broken
   * state, and a file restore from the oldest backup deleted that backup before extracting from it.
   * `preserve` names an archive the caller is about to read, which no prune may remove.
   */
  async function checkpoint({ id, reason, preserve = null }, { progress = null } = {}) {
    progress?.(`Checkpoint before ${reason}: backing up current data first`, "stdout");
    const result = await backup({ id, keep: checkpointKeep, checkpointReason: reason, preserve }, { progress });
    return { artifact: result.artifact, checksumSha256: result.checksumSha256, sizeBytes: result.sizeBytes, downtimeMs: result.downtimeMs };
  }

  /**
   * What is at `relative` in an app's folder, as a backup would archive it, never following a link:
   * `{ state: "present" }`, `{ state: "absent" }`, `{ state: "link", at, target }` for a link on the
   * way or at the name, or `{ state: "other", at }` for a project file that is not a plain file.
   */
  async function archivedEntry(directory, relative, kind) {
    const parts = relative.split("/").filter(Boolean);
    let current = directory;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const info = await lstat(current).catch((error) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; });
      if (!info) return { state: "absent" };
      const at = parts.slice(0, index + 1).join("/");
      if (info.isSymbolicLink()) return { state: "link", at, target: await readlink(current).catch(() => "somewhere else") };
      if (index < parts.length - 1 && !info.isDirectory()) return { state: "absent" };
      if (index === parts.length - 1 && kind === "file" && !info.isFile()) return { state: "other", at };
    }
    return { state: "present" };
  }

  /** Why a backup was refused for what archivedEntry found. */
  function unfitWords(manifest, directory, unfit) {
    const links = unfit.filter((entry) => entry.state === "link");
    const said = unfit.map((entry) => (entry.state === "link" ? `${entry.at} is a link to ${entry.target}` : `${entry.at} is not a plain file`)).join(", and ");
    const one = links.length === 1;
    const why = links.length
      ? `: a backup would hold only the link${one ? "" : "s"}, none of what ${one ? "it points" : "they point"} at, and a restore refuses a link where BoxPilot writes ${manifest.name}'s files as root. Move the data back into ${links.map((entry) => path.join(directory, entry.at)).join(" and ")}, or mount the other disk there itself rather than linking to it, then back up again.`
      : `, which BoxPilot never writes there, and a restore refuses. Remove ${unfit.length === 1 ? "it" : "them"}, then save ${manifest.name}'s settings again, which writes its project files afresh.`;
    return `${manifest.name} was not backed up; nothing was stopped. In its folder ${said}${why}`;
  }

  /**
   * Consistent backup of an app's managed data: stop, tar the compose project plus every
   * backup-flagged managed volume, restart, then prune to `keep` copies. hostPath volumes
   * (locations the operator manages) are listed as skipped, never silently included.
   */
  /**
   * `checkpointReason` and `preserve` are for checkpoint() only; the registry operation passes neither.
   * `safetyCopy` is for a restore's copy of the app as it found it, recorded as such so that a restore
   * looking for an app's newest data never takes it (machine-snapshot-helper newestArchiveFor).
   * @param {{ id: string, keep?: number | null, checkpointReason?: string | null, preserve?: string | null, safetyCopy?: { restoring: string } | null }} request
   * @param {{ progress?: ((line: string, stream: string) => void) | null }} [deps]
   */
  async function backup({ id, keep = 5, checkpointReason = null, preserve = null, safetyCopy = null }, { progress = null } = {}) {
    const manifest = await ensureManifest(id);
    const state = await readState(id);
    if (!state) throw new Error(`${manifest.name} has no data to back up`);
    if (keep !== null && (!Number.isInteger(keep) || keep < 1 || keep > 30)) throw new Error("keep must be a whole number between 1 and 30");
    const directory = dirFor(id);
    // What goes into the archive is looked at first, never through a link (R5B3-1): tar archives a
    // link as a link, so a data folder the owner moved to another disk and linked back made backups
    // holding only the link, which the rehearsal passed and every restore refuses.
    const unfit = [];
    const contents = [];
    const add = async (relative, kind) => {
      const found = await archivedEntry(directory, relative, kind);
      if (found.state === "present") contents.push(relative);
      else if (found.state !== "absent") unfit.push(found);
    };
    await add("boxpilot.json", "file");
    // Uninstalled apps have no compose.yaml.
    for (const name of ["compose.yaml", ".env"]) await add(name, "file");
    const skippedHostPaths = [];
    const skippedFolders = [];
    const skippedVolumes = [];
    // The folders the owner chose (M91): the catalog's default was recorded, so a photo library moved
    // to /mnt/bigdisk/photos was said to be /srv/immich, and the folder really left out never named.
    const chosen = sanitizeStoredValues(manifest, state && typeof state === "object" ? state.values ?? {} : {}).volumes;
    for (const volume of manifest.volumes) {
      // Anything not going into the archive is recorded, so the owner is told what a backup leaves out
      // — whether it is a folder they chose or a volume the manifest does not archive.
      if (!volume.backup || !volume.path) {
        if (volume.hostPath) {
          const folder = volume.configurable && typeof chosen[volume.id] === "string" && chosen[volume.id].startsWith("/") ? chosen[volume.id] : volume.hostPath;
          skippedHostPaths.push(folder);
          skippedFolders.push({ label: volume.label ?? volume.id, path: folder });
        } else if (volume.path) skippedVolumes.push(volume.label ?? volume.id);
        continue;
      }
      await add(volume.path, "folder");   // absent: not created yet
    }
    for (const sidecar of manifest.sidecars ?? []) {
      for (const volume of sidecar.volumes) {
        if (!volume.backup) continue;
        await add(volume.path, "folder");
      }
    }
    if (unfit.length) throw new Error(unfitWords(manifest, directory, unfit));
    const status = await containerStatus(id);
    const wasRunning = status.running;
    const backupDirectory = backupDirFor(id);
    // Names are second-granular; a checkpoint followed by a restore's safety copy can land in
    // the same second, so step forward until the name is free instead of overwriting.
    let stamp = null; let artifact = null;
    for (let offset = 0; offset < 120; offset += 1) {
      stamp = new Date(clock().getTime() + offset * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
      artifact = path.join(backupDirectory, `${stamp}.tar.gz`);
      if (!(await stat(artifact).then(() => true, () => false))) break;
      if (offset === 119) throw new Error("Could not find a free backup name");
    }
    // The archive is written under a name no listing reads, and takes its own only once it is whole
    // and described, so a backup cut off part-way is never counted as one, pruned against, or mirrored.
    const partial = `${artifact}.partial`;
    // Said on disk before the app stops. A power cut or a restart mid-backup leaves the app stopped
    // by hand, which Docker's unless-stopped never undoes, and half an archive; the helper's next
    // start reads this and puts both right (resumeInterruptedBackup).
    // A marker already here is a backup cut off whose resume is still waiting for Docker: the app it
    // stopped is started again after this one, as the resume would have, and its half archive goes.
    const cutOff = await readFileWithoutFollowing(interruptedBackupMarker(id)).then((text) => { try { return JSON.parse(text); } catch { return null; } }, () => null);
    const restartAfter = wasRunning || cutOff?.restart === true;
    if (typeof cutOff?.partial === "string" && /^\d{8}T\d{6}Z\.tar\.gz\.partial$/.test(cutOff.partial)) await rm(path.join(backupDirectory, cutOff.partial), { force: true }).catch(() => {});
    await replaceFileWithoutFollowing(interruptedBackupMarker(id), JSON.stringify({ startedAt: clock().toISOString(), partial: path.basename(partial), restart: restartAfter }), { mode: 0o600 });
    const started = clock().getTime();
    const server = await serverForRecord(identity, progress);
    let downtimeMs = null;
    let restartError = null;
    let meta = null;
    try {
      if (wasRunning) {
        progress?.(`Stopping ${manifest.name} for a consistent backup...`, "stdout");
        const stop = await compose(id, ["stop"], { timeout: stopBudgetMs(manifest, backupLimitsMs.stop), progress });
        if (!stop.ok) throw new Error(`docker compose stop failed: ${redact(stop.stderr).split("\n").slice(-3).join(" ")}`);
      }
      try {
        await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
        progress?.(`$ tar -czf ${stamp}.tar.gz ${contents.join(" ")}`, "stdout");
        const archive = await runCommand(tarBinary, ["-czf", partial, "-C", directory, ...contents], { timeout: backupLimitsMs.archive, maxBuffer: 4 * 1024 * 1024 });
        if (!archive.ok) throw new Error(`The backup could not be written: ${archive.stderr.split("\n").filter(Boolean).slice(-2).join(" ") || "no reason given"}. No backup was kept.`);
      } catch (error) {
        await rm(partial, { force: true }).catch(() => {});
        // Said with the failure: a start that did not work left the app down while the job spoke
        // only of tar (a full disk fails both).
        const back = restartAfter ? await compose(id, ["start"], { timeout: backupLimitsMs.start, progress }).catch((failure) => ({ ok: false, stderr: failure.message })) : { ok: true };
        if (!back.ok) throw new Error(`${String(error.message).replace(/[.\s]+$/, "")}. ${manifest.name} did not start again either: ${redact(back.stderr ?? "").split("\n").slice(-3).join(" ") || "docker compose start failed"}`);
        if (restartAfter && error instanceof Error) error.message = `${error.message.replace(/[.\s]+$/, "")}. ${manifest.name} was started again.`;
        throw error;
      } finally {
        if (wasRunning) downtimeMs = clock().getTime() - started;
      }
      if (restartAfter) {
        const start = await compose(id, ["start"], { timeout: backupLimitsMs.start, progress });
        if (!start.ok) restartError = redact(start.stderr).split("\n").slice(-3).join(" ");
      }
      await syncFile(partial);
      const [checksumSha256, artifactStat] = await Promise.all([sha256File(partial), stat(partial)]);
      // `recordVersion` 2 (M91): a record that says whether it is a restore's safety copy, and whether
      // the app was one a snapshot restore installed without its data (`snapshotRestore` with no
      // `dataFrom`), so a restore taking each app's newest data can tell either from the app's data.
      // An earlier release's record says neither (machine-snapshot-helper unusableBecause).
      const snapshotRestore = typeof state.restoredFrom === "string"
        ? { snapshotRestore: { snapshot: state.restoredFrom, installedAt: state.restoredInstalledAt ?? state.installedAt ?? null, dataFrom: typeof state.restoredDataFrom === "string" ? state.restoredDataFrom : null, ...(recordedServer({ server: state.restoredServer }) ? { server: recordedServer({ server: state.restoredServer }) } : {}) } }
        : {};
      meta = { recordVersion: appBackupRecordVersion, id, ...(server ? { server } : {}), createdAt: clock().toISOString(), artifact: path.basename(artifact), checksumSha256, sizeBytes: artifactStat.size, downtimeMs, contents, skippedVolumes, skippedHostPaths, skippedFolders, image: state.image?.reference ?? null, ...(checkpointReason ? { checkpoint: { reason: checkpointReason } } : {}), ...(safetyCopy ? { safetyCopy } : {}), ...snapshotRestore };
      await writeFileDurably(path.join(backupDirectory, `${stamp}.json`), JSON.stringify(meta, null, 2), { mode: 0o600 });
      await rename(partial, artifact);
      if (restartError) throw new Error(`The backup succeeded (${path.basename(artifact)}), but ${manifest.name} did not start again: ${restartError}`);
    } finally {
      // Not reached when the process dies mid-backup, which is when the marker is wanted.
      await rm(interruptedBackupMarker(id), { force: true }).catch(() => {});
    }
    let pruned = [];
    // A machine snapshot restores each app from the backup that was its newest when the snapshot was
    // taken, usually older than the newest few kept here, so none of those goes (housekeeping keeps
    // them too). A snapshot that cannot be read could name any of them: then nothing goes this time.
    let referenced = null;
    if (keep !== null) {
      try {
        referenced = (await snapshotBackupReferences({ snapshotRoot: machineSnapshotRoot, run: runCommand, tarBinary })).get(id) ?? new Set();
      } catch (error) {
        // Named, with where to remove it: one damaged snapshot keeps every app's older copies.
        const damaged = Array.isArray(error.unreadable) && error.unreadable.length;
        progress?.(`Kept every older backup of ${manifest.name}: ${error.message}, and one it restores from may be among them.${damaged ? ` If ${error.unreadable.length === 1 ? "it is" : "they are"} damaged, remove ${error.unreadable.length === 1 ? "it" : "them"} from Housekeeping on the System page; until then no app's older backups are removed.` : ""}`, "stderr");
      }
    }
    if (referenced) {
      // Each kind is counted against its own kind only. An archive without metadata is treated as
      // the owner's, so a checkpoint never removes something it cannot identify as a checkpoint.
      const names = (await readdir(backupDirectory)).filter((name) => backupNamePattern.test(name)).sort().reverse();
      const sameKind = [];
      for (const name of names) {
        let entryMeta = null;
        try { entryMeta = JSON.parse(await readFile(path.join(backupDirectory, name.replace(/\.tar\.gz$/, ".json")), "utf8")); } catch { entryMeta = null; }
        // Another server's, fetched from a folder both mirror to, is neither counted nor removed (U6).
        if (isAnotherServers(entryMeta, server)) continue;
        if (Boolean(entryMeta?.checkpoint) === Boolean(checkpointReason)) sameKind.push(name);
      }
      // Never the copy just written: with the clock behind the copies already here (a dead clock
      // battery before the time is set), the new one sorted last and was pruned as the oldest, and
      // the job still said it had backed up.
      const behind = sameKind.slice(keep).filter((name) => name !== preserve && name !== meta.artifact);
      pruned = behind.filter((name) => !referenced.has(name));
      if (pruned.length < behind.length) progress?.(`Kept ${behind.length - pruned.length} older cop${behind.length - pruned.length === 1 ? "y" : "ies"} a machine snapshot restores ${manifest.name} from`, "stdout");
      for (const name of pruned) {
        await rm(path.join(backupDirectory, name), { force: true });
        await rm(path.join(backupDirectory, name.replace(/\.tar\.gz$/, ".json")), { force: true });
      }
    }
    progress?.(`Backup ${meta.artifact} written (${meta.sizeBytes} bytes)${pruned.length ? `; pruned ${pruned.length} old cop${pruned.length === 1 ? "y" : "ies"}` : ""}`, "stdout");
    return { backedUp: true, ...meta, pruned };
  }

  /**
   * What an app backup leaves out on purpose, which a restore therefore keeps from the app folder it
   * replaces: the folders marked `backup: false` of the app and its sidecars (downloaded models, a
   * cache, an export folder, a mailbox) and the config files the manifest ships (a prometheus.yml),
   * which the deployer writes and the compose file mounts. Relative to the app folder, shortest first.
   * `all` also names what BoxPilot itself keeps beside an app's project and no backup holds (the
   * address Homepage's links are written for): a restore deleted it with the folder it replaced.
   */
  function keptOutOfBackup(manifest) {
    const folders = [...manifest.volumes, ...(manifest.sidecars ?? []).flatMap((sidecar) => sidecar.volumes ?? [])].filter((volume) => volume.path && !volume.backup).map((volume) => volume.path);
    const files = (manifest.files ?? []).map((file) => path.posix.normalize(file.path)).filter((relative) => !relative.startsWith("..") && !path.posix.isAbsolute(relative));
    return { folders, files, all: [...new Set([...folders, ...files, homepageSyncFile])].sort((a, b) => a.length - b.length) };
  }

  /**
   * Why a link the owner left at a folder backups leave out (R5B3-4: downloaded models moved to
   * another disk) cannot be carried into a restored app folder, or null when it can: where it leads,
   * every link resolved (a not-yet-mounted tail too), must pass what an install checks a folder the
   * owner chooses against, a protected system location, and must not be inside BoxPilot's own
   * folders (another app's, this app's own, the backups). A backup never brings such a link: one in
   * an archive at a folder BoxPilot manages is refused before anything changes (linksWhereBoxPilotWrites),
   * and so is a backup of an archived folder that is one (archivedEntry). This one is the owner's,
   * on this server, in the folder the restore replaces.
   */
  async function ownersLinkRefusal(link) {
    const real = await resolveExisting(link, { realpath: realpathOf });
    if (isDeniedHostPath(real)) return `${real}, a protected system location`;
    const inside = (base) => { const relative = path.relative(path.resolve(base), real); return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)); };
    if ([root, backupRoot, machineSnapshotRoot].some(inside)) return `${real}, inside BoxPilot's own folders`;
    return null;
  }

  /**
   * Take set-user-id and set-group-id off every regular file under `root`, an archive just unpacked.
   *
   * tar as root reproduces whatever mode an archive names, and an app backup is only as trustworthy
   * as whoever last held the file: a set-user-id binary in it would come back root's, in a folder a
   * container mounts. `--no-same-owner` is not the answer here, as it is for a machine snapshot: it
   * hands every file to root, and an app whose data must belong to its container user (a Postgres
   * data directory, a PUID 1000 app's files) cannot start or write after the restore. Nor is
   * `--no-same-permissions`, which applies the helper's umask (0077) and takes group and other
   * access from files a container reads as another user. So owners and permissions stay as archived,
   * and only these two bits go. Links are never followed; folders keep set-group-id, which grants
   * nothing.
   *
   * And take out everything that is neither a regular file, a folder nor a link (sweep 4). tar as
   * root makes the named pipes an archive lists (the helper's PrivateDevices stops device nodes, and
   * an archive cannot hold a socket, but one is removed all the same): a pipe where BoxPilot or an
   * app later reads waits for ever, and a backup BoxPilot made holds none, since the apps that use
   * one make it again when they start. Removed with a warning naming each rather than refusing the
   * restore, so an app's real data with a stray pipe in it still comes back. Every entry is looked
   * at with lstat, and nothing is followed. Returns both lists, relative to `root`.
   */
  async function settleUnpacked(root, progress = null) {
    const cleared = [];
    const removed = [];
    const walk = async (directory) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) { await walk(full); continue; }
        const info = await lstat(full);
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) { await walk(full); continue; }
        const relative = path.relative(root, full).split(path.sep).join("/");
        if (!info.isFile()) { await unlink(full); removed.push(relative); continue; }
        if (!(info.mode & 0o6000)) continue;
        await chmod(full, info.mode & 0o1777);
        cleared.push(relative);
      }
    };
    await walk(root);
    cleared.sort(); removed.sort();
    const some = (list) => `${list.slice(0, 10).join(", ")}${list.length > 10 ? ", ..." : ""}`;
    if (cleared.length) progress?.(`Cleared set-user-id and set-group-id from ${cleared.length} file${cleared.length === 1 ? "" : "s"} the backup marked so: ${some(cleared)}`, "stderr");
    if (removed.length) progress?.(specialFilesWords(removed), "stderr");
    return { cleared, removed };
  }

  /** The warning for what settleUnpacked took out of a restore. */
  function specialFilesWords(removed) {
    const one = removed.length === 1;
    return `Not restored: ${removed.slice(0, 10).join(", ")}${removed.length > 10 ? `, and ${removed.length - 10} more` : ""}, ${one ? "a pipe, socket or device" : "pipes, sockets or devices"} in the backup, which BoxPilot does not unpack as root into a folder a container mounts. An app that uses one makes it again when it starts.`;
  }

  /** Whether `relative` is under `base` through real folders only: "present", "absent", or "unsafe" (a link or a file on the way). */
  async function entryAt(base, relative) {
    const parts = relative.split("/");
    let current = base;
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const info = await lstat(current).catch((error) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; });
      if (!info) return "absent";
      if (index < parts.length - 1 && (info.isSymbolicLink() || !info.isDirectory())) return "unsafe";
    }
    return "present";
  }

  /**
   * Where a backup unpacked into `directory` has a symbolic link at a place BoxPilot writes as root,
   * relative to `directory`, sorted: its project files and their temporary names, the folders it
   * makes and hands to the app's user, and the folders on the way to the config files it ships.
   * A file there that is not a regular file (a pipe, a device) is named too: every later read of it
   * would wait or read a device. So is one with another name (a hard link, R5S2-2): the archive can
   * make boxpilot.json or compose.yaml the same file as one in the app's data folder.
   *
   * A backup is only as trustworthy as whoever last held the file, and tar puts a link wherever the
   * archive says. One at `.env.tmp` made the restore's own rewrite of the project write `.env` over
   * whatever it pointed at; one at `data` would have every later deploy create and chown folders
   * through it, and Docker mount whatever it points at into the container. BoxPilot never writes a
   * link at any of these names, so a backup it made holds none.
   */
  async function linksWhereBoxPilotWrites(directory, manifest) {
    const volumes = [...manifest.volumes, ...(manifest.sidecars ?? []).flatMap((sidecar) => sidecar.volumes ?? [])].filter((volume) => volume.path).map((volume) => volume.path);
    const shipped = keptOutOfBackup(manifest).files;
    const found = new Set();
    for (const relative of [...projectFileNames, ...scratchFileNames, ...volumes, ...shipped]) {
      const parts = path.posix.normalize(relative).split("/").filter((part) => part && part !== ".");
      let current = directory;
      for (const [index, part] of parts.entries()) {
        current = path.join(current, part);
        const info = await lstat(current).catch((error) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return null; throw error; });
        if (!info) break;
        const name = parts.slice(0, index + 1).join("/");
        if (info.isSymbolicLink()) { found.add(name); break; }
        if ((projectFileNames.includes(name) || scratchFileNames.includes(name)) && !info.isFile()) { found.add(name); break; }
        // A hard link is a regular file too (R5S2-2): boxpilot.json the same file as data/x is a file
        // the container rewrites through its own volume, after every check here has looked at it.
        if (index === parts.length - 1 && !volumes.includes(relative) && info.isFile() && info.nlink > 1) { found.add(name); break; }
      }
    }
    return [...found].sort();
  }

  /**
   * Why a restore of `what` from a backup with `planted` (linksWhereBoxPilotWrites) was refused. A
   * data folder there can be the owner's own doing rather than a crafted archive: one moved to another
   * disk with a link left in its place was archived as that link until backups refused it (R5B3-1).
   */
  function plantedWords(manifest, planted, what = manifest.name) {
    const one = planted.length === 1;
    const folders = new Set([...manifest.volumes, ...(manifest.sidecars ?? []).flatMap((sidecar) => sidecar.volumes ?? [])].filter((volume) => volume.path).map((volume) => path.posix.normalize(volume.path).replace(/\/$/, "")));
    const linkedFolders = planted.filter((name) => folders.has(name));
    const how = linkedFolders.length
      ? ` If ${linkedFolders.join(" and ")} ${linkedFolders.length === 1 ? "was a link" : "were links"} in ${manifest.name}'s folder when this backup was taken (to another disk, say), the backup holds only that link and none of what it pointed at; backups now refuse such a folder instead of taking it.`
      : "";
    return `${what} was not restored; nothing was changed. In this backup ${planted.join(", ")} ${one ? "is a link, or not a plain file," : "are links, or not plain files,"} where BoxPilot writes ${manifest.name}'s own files as root: restored, the next change to ${manifest.name} would have written through ${one ? "it" : "them"} to somewhere else on this server.${how}`;
  }

  /** Backups on disk for one app, newest first. The filesystem is the source of truth. */
  /**
   * How many backups each app has, from one walk of the backup root. The recovery kit needs only
   * the counts, and asking per app cost a helper round trip and a directory walk each.
   */
  async function countAppBackups() {
    const backupRootPath = path.resolve(backupRoot);
    let entries;
    try {
      entries = await readdir(backupRootPath, { withFileTypes: true });
    } catch (error) {
      // A root that does not exist yet genuinely holds nothing; one that cannot be read is
      // unknown, and reporting it as zero would tell the owner every app is unprotected.
      if (error.code !== "ENOENT") return { available: false, counts: {}, reason: error.message };
      entries = [];
    }
    const counts = {};
    // Apps whose backups are kept although the app is not installed (M91): after "Delete data" the
    // sheet lost its Backups tab and the Backups page listed installed apps only, so the backups the
    // purge promised to keep could not be reached, though a restore needs no install.
    const notInstalled = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const names = (await readdir(path.join(backupRootPath, entry.name)).catch(() => [])).filter((name) => backupNamePattern.test(name));
      counts[entry.name] = names.length;
      if (!names.length || !idPattern.test(entry.name)) continue;
      const state = await Promise.resolve().then(() => readState(entry.name)).catch(() => null);
      if (state?.installed) continue;
      const manifest = await Promise.resolve().then(() => ensureManifest(entry.name)).catch(() => null);
      if (!manifest) continue;
      const newest = names.sort().at(-1);
      const meta = await readFileWithoutFollowing(path.join(backupRootPath, entry.name, newest.replace(/\.tar\.gz$/, ".json"))).then(JSON.parse).catch(() => null);
      notInstalled.push({ id: entry.name, name: manifest.name, backups: names.length, newestAt: typeof meta?.createdAt === "string" ? meta.createdAt : null });
    }
    return { available: true, counts, notInstalled };
  }

  /**
   * Which installed apps actually have a backup, and how old the newest one is.
   *
   * BoxPilot warned when its own database backup went stale and when nothing had been mirrored
   * off-box, but never that an *application* had never been backed up at all — so a server could
   * reach a dozen apps holding passwords, photos and documents with nothing protecting any of
   * them, and nothing saying so. An app counts as protectable when at least one of its volumes is
   * marked for backup; the rest (caches, downloaded models) are excluded on purpose and should not
   * be reported as unprotected.
   */
  async function backupProtection() {
    const { manifests } = await catalog.all();
    const backupRootPath = path.resolve(backupRoot);
    const self = await serverForRecord(identity);
    const apps = [];
    let readable = true;
    for (const manifest of manifests) {
      const state = await readState(manifest.id);
      if (!state?.installed) continue;
      const protectable = keepsBackupData(manifest);
      const directory = path.join(backupRootPath, manifest.id);
      let names = [];
      try { names = (await readdir(directory)).filter((name) => backupNamePattern.test(name)); }
      catch (error) { if (error.code !== "ENOENT") readable = false; names = []; }
      let newestAt = null;
      let backups = 0;
      for (const name of names.sort().reverse()) {
        const meta = await readFile(path.join(directory, name.replace(/\.tar\.gz$/, ".json")), "utf8").then(JSON.parse).catch(() => null);
        // Another server's protects nothing here (U6), except the one a restore gave this app its data from.
        if (isAnotherServers(meta, self) && state.restoredDataFrom !== name) continue;
        backups += 1;
        if (backups > 1) continue;
        const artifact = await stat(path.join(directory, name)).catch(() => null);
        newestAt = meta?.createdAt ?? artifact?.mtime?.toISOString() ?? null;
      }
      apps.push({ id: manifest.id, name: manifest.name, protectable, backups, newestAt });
    }
    // A root that cannot be read is unknown, not empty: reporting zero would tell the owner every
    // app is unprotected and invite them to "fix" something that may be fine.
    return { available: readable, apps, generatedAt: clock().toISOString() };
  }

  /**
   * The archives in one folder, newest first, each with its record. Neither is read through a link:
   * the backup drive is only as trustworthy as whoever last held it.
   */
  async function archivesIn(directory, location) {
    const names = (await readdir(directory).catch(() => [])).filter((name) => backupNamePattern.test(name)).sort().reverse();
    const backups = [];
    const self = await serverForRecord(identity);
    for (const name of names) {
      const artifactStat = await lstat(path.join(directory, name)).catch(() => null);
      if (!artifactStat?.isFile()) continue;
      let meta = null;
      try { meta = JSON.parse(await readFileWithoutFollowing(path.join(directory, name.replace(/\.tar\.gz$/, ".json")))); } catch { meta = null; }
      const skippedFolders = Array.isArray(meta?.skippedFolders) ? meta.skippedFolders.filter((folder) => typeof folder?.label === "string" && typeof folder?.path === "string") : [];
      backups.push({ artifact: name, location, createdAt: meta?.createdAt ?? artifactStat.mtime?.toISOString() ?? null, sizeBytes: meta?.sizeBytes ?? artifactStat.size ?? null, checksumSha256: meta?.checksumSha256 ?? null, downtimeMs: meta?.downtimeMs ?? null, skippedHostPaths: meta?.skippedHostPaths ?? [], skippedFolders, skippedVolumes: meta?.skippedVolumes ?? [], image: meta?.image ?? null, safetyCopy: Boolean(meta?.safetyCopy), otherServer: isAnotherServers(meta, self) ? recordedServer(meta) : null });
    }
    return backups;
  }

  /**
   * The backup drive's archives of an app, or null when the drive did not answer in time: a network
   * share behind an automount that is off is waited out at every read, and this list is waited on.
   */
  async function mirrorArchives(id, waitMs = 5_000) {
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
    try {
      return await Promise.race([archivesIn(mirrorDirFor(id), "drive"), late]);
    } finally { clearTimeout(timer); }
  }

  /**
   * An app's backups, newest first: this server's own, then those only on the backup drive (M91),
   * marked `location: "drive"`. After a rebuild the server holds just the archive a snapshot restore
   * copied in, while every nightly since sits on the drive. One on both is listed once, as this
   * server's. `drive` says whether the drive answered.
   */
  async function listAppBackups({ id }) {
    await ensureManifest(id);
    const backupDirectory = backupDirFor(id);
    const local = await archivesIn(backupDirectory, "local");
    const here = new Set(local.map((backup) => backup.artifact));
    const mirrored = await mirrorArchives(id);
    const onlyOnDrive = (mirrored ?? []).filter((backup) => !here.has(backup.artifact));
    const backups = [...local, ...onlyOnDrive].sort((left, right) => right.artifact.localeCompare(left.artifact));
    return { id, directory: backupDirectory, backups, drive: { answered: mirrored !== null, onlyThere: onlyOnDrive.length } };
  }

  /**
   * Where an archive of an app is: this server's store, else the backup drive's mirror. Only a regular
   * file at either counts; null when neither has it.
   */
  async function archiveLocation(id, backupName) {
    const { artifact } = backupArtifactFor(id, backupName);
    if ((await lstat(artifact).catch(() => null))?.isFile()) return { location: "local", artifact };
    const onDrive = path.join(mirrorDirFor(id), backupName);
    if ((await lstat(onDrive).catch(() => null))?.isFile()) return { location: "drive", artifact: onDrive };
    return null;
  }

  /**
   * Why the backup drive's archive of this name is not a copy of the one here: its record names another server, and
   * two servers' nightly backups of one app can share a name (U6). Null when it may be a copy.
   * @param {string} id @param {string} backupName @returns {Promise<string | null>}
   */
  async function notACopyOnDrive(id, backupName) {
    const recordIn = (directory) => readFile(path.join(directory, backupName.replace(/\.tar\.gz$/, ".json")), "utf8").then(JSON.parse).catch(() => null);
    const here = recordedServer(await recordIn(backupDirFor(id))) ?? await serverForRecord(identity);
    const drive = await recordIn(mirrorDirFor(id));
    return isAnotherServers(drive, here) ? `The backup drive's archive of that name was made by ${serverWords(recordedServer(drive))}, so it is not a copy of this one.` : null;
  }

  /**
   * What `read` makes of an archive: this server's copy, and the backup drive's when that one cannot
   * be read (B5), as a restore goes on to use it. Throws the first failure when neither can.
   * @template T @param {string} id @param {string} backupName @param {(artifact: string) => Promise<T>} read @returns {Promise<T>}
   */
  async function readingArchive(id, backupName, read) {
    const found = await archiveLocation(id, backupName);
    if (!found) throw new Error(`Backup ${backupName} does not exist`);
    try { return await read(found.artifact); } catch (error) {
      const onDrive = path.join(mirrorDirFor(id), backupName);
      if (found.location === "drive" || !(await lstat(onDrive).catch(() => null))?.isFile()) throw error;
      const other = await notACopyOnDrive(id, backupName);
      if (other) throw new Error(`${error.message} ${other}`);
      return read(onDrive).catch(() => { throw error; });
    }
  }

  /**
   * Rehearse a restore without performing one (M20.3). A checksum proves the bytes are the bytes
   * that were written; it does not prove the archive can be opened, or that what comes out is the
   * app.
   *
   * Nothing is written to disk to find that out. An earlier version of this unpacked the archive
   * into scratch space beside the backups, which was wrong twice over: the off-box mirrors copy
   * that tree and never delete, so a half-extracted `.env` would be pushed to the destination and
   * stay there; and a large app would fill the filesystem holding every backup and every app's
   * live data, unattended, at half past three in the morning.
   *
   * Reading the archive proves as much. `tar -tzf` has to decompress the entire stream to reach
   * every header, so a corrupt byte, a truncated member, or a bad gzip checksum anywhere fails it,
   * and the output is a list of names rather than the data. The compose file is then read on its
   * own, because being able to redeploy from the archive is the thing being rehearsed.
   */
  async function verifyAppBackup({ id, backup: backupName = null }, { progress = null } = {}) {
    const manifest = await ensureManifest(id);
    const backupDirectory = backupDirFor(id);
    const names = await readdir(backupDirectory).catch(() => []);
    const available = names.filter((name) => backupNamePattern.test(name)).sort().reverse();
    const target = backupName ?? available[0] ?? null;
    if (!target) throw new Error(`${manifest.name} has no backup to check`);
    if (!backupNamePattern.test(target)) throw new Error("Backup name is invalid");
    const artifact = path.join(backupDirectory, target);
    const info = await stat(artifact).catch(() => null);
    if (!info) throw new Error(`Backup ${target} does not exist`);
    const startedAt = clock().getTime();
    let meta = null;
    try { meta = JSON.parse(await readFile(path.join(backupDirectory, target.replace(/\.tar\.gz$/, ".json")), "utf8")); } catch { meta = null; }

    const fail = (reason) => ({ verified: false, id, backup: target, checkedAt: clock().toISOString(), sizeBytes: info.size, reason, durationMs: clock().getTime() - startedAt });

    if (meta?.checksumSha256) {
      progress?.(`Checking the checksum of ${target}...`, "stdout");
      const actual = await sha256File(artifact);
      if (actual !== meta.checksumSha256) return fail("The archive does not match the checksum recorded when it was written, so it has been damaged since.");
    }
    // Stream the member list rather than buffering it. `tar -tzf` prints one name per file, and an
    // app with a large mail store or photo library has enough files that the whole list would blow
    // a fixed stdout buffer and read as damage on a perfectly good archive. onLine counts them and
    // keeps only the top-level names, so memory stays flat however many files the backup holds.
    progress?.(`$ tar -tzf ${target} (reads the whole archive; writes nothing)`, "stdout");
    const topLevel = new Set();
    let memberCount = 0;
    const shipped = new Set(keptOutOfBackup(manifest).files);
    const shippedInArchive = new Set();
    // The folders a backup archives, each seen as a folder (`data/`, or something under it) or only
    // as a bare name: tar lists a folder with its slash, so `data` alone is a link or a file there,
    // and the backup holds none of the folder's data (R5B3-1).
    const folders = [...manifest.volumes, ...(manifest.sidecars ?? []).flatMap((sidecar) => sidecar.volumes ?? [])].filter((volume) => volume.backup && volume.path).map((volume) => path.posix.normalize(volume.path).replace(/\/$/, ""));
    const bare = new Set();
    const asFolder = new Set();
    const listed = await runCommand(tarBinary, ["-tzf", artifact], {
      timeout: 60 * 60_000,
      onLine: (line, stream) => {
        if (stream !== "stdout") return;   // tar warns on stderr; a warning is not an archive member
        const name = String(line ?? "").trim();
        if (!name) return;
        memberCount += 1;
        const first = name.replace(/^\.\//, "").split("/")[0];
        if (first) topLevel.add(first);
        const member = name.replace(/^\.\//, "").replace(/\/$/, "");
        if (shipped.has(member)) shippedInArchive.add(member);
        const raw = name.replace(/^\.\//, "");
        for (const folder of folders) {
          if (raw === folder) bare.add(folder);
          else if (raw.startsWith(`${folder}/`)) asFolder.add(folder);
        }
      },
    });
    if (!listed.ok) return fail(`The archive could not be read all the way through: ${redact(listed.stderr).split("\n").slice(-2).join(" ")}`);
    const expected = meta?.contents ?? ["compose.yaml"];
    const missing = expected.filter((entry) => !topLevel.has(entry.split("/")[0]));
    if (missing.length) return fail(`The archive is missing ${missing.join(", ")}, which the backup says it contains.`);
    const linked = folders.filter((folder) => bare.has(folder) && !asFolder.has(folder));
    if (linked.length) return fail(`The archive holds ${linked.join(" and ")} as a link, not the folder and what is in it: ${linked.length === 1 ? "it was a link" : "they were links"} in ${manifest.name}'s folder when the backup was taken (to another disk, say), so the backup has none of that data, and a restore refuses it.`);

    // Read the compose file out on its own. No --occurrence: that is GNU tar only, and this has to
    // behave the same wherever it runs. It costs a second pass over the archive, which a weekly
    // background rehearsal can afford.
    const compose = await runCommand(tarBinary, ["-xzOf", artifact, "compose.yaml"], { timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024 });
    if (!compose.ok || !compose.stdout.trim()) return fail("The archive has no compose.yaml, so it could not be redeployed from.");
    let archivedCompose;
    try { archivedCompose = YAML.parse(compose.stdout); } catch (error) { return fail(`The compose file in the archive is not valid YAML: ${error.message}`); }

    // A config file the manifest ships is never archived: the restore keeps it from the app folder
    // (keptOutOfBackup). One the archived compose file mounts that the folder no longer has would
    // come back as a directory Docker makes in its place, and the app would not start.
    const mountedSources = new Set(Object.values(archivedCompose?.services ?? {}).flatMap((service) => (Array.isArray(service?.volumes) ? service.volumes : []))
      .map((volume) => (typeof volume === "string" ? volume.split(":")[0] : volume?.source))
      .filter((source) => typeof source === "string" && source.startsWith("./"))
      .map((source) => path.posix.normalize(source)));
    const lost = [];
    for (const relative of shipped) {
      if (!mountedSources.has(relative) || shippedInArchive.has(relative)) continue;
      if ((await entryAt(dirFor(id), relative)) !== "present") lost.push(relative);
    }
    if (lost.length) return fail(`Restoring it would leave ${lost.join(", ")} missing: the backup does not hold ${lost.length === 1 ? "that config file" : "those config files"} (${manifest.name} ships them, so no backup does) and ${manifest.name}'s folder no longer has ${lost.length === 1 ? "it" : "them"} to keep, so Docker would make a folder in ${lost.length === 1 ? "its" : "their"} place and ${manifest.name} would not start. Saving ${manifest.name}'s settings again writes ${lost.length === 1 ? "it" : "them"} back.`);

    const durationMs = clock().getTime() - startedAt;
    progress?.(`${target} reads cleanly: ${memberCount} entr${memberCount === 1 ? "y" : "ies"}, compose.yaml valid`, "stdout");
    return { verified: true, id, backup: target, checkedAt: clock().toISOString(), sizeBytes: info.size, entries: topLevel.size, members: memberCount, contents: expected, checksumVerified: Boolean(meta?.checksumSha256), durationMs, reason: null };
  }

  /**
   * Whether a backup's saved settings can write its compose file again for this server, or why it is
   * started exactly as archived instead (`verbatim`): there are none ("no-settings"), the owner
   * edited the file by hand ("edited"), or they no longer fit the catalog ("unfit", with `errors`).
   * `{ values }` when they can. The restore and the review before it both decide here, so what the
   * dialog says will be started verbatim is what the restore starts verbatim.
   */
  function archivedSettingsFit(manifest, state, existingEnv) {
    if (!state || typeof state !== "object") return { verbatim: "no-settings" };
    if (state.rawEdited) return { verbatim: "edited" };
    const { values, errors } = resolveValues(manifest, withSavedSecrets(manifest, sanitizeStoredValues(manifest, state.values ?? {}), existingEnv));
    if (errors.length) return { verbatim: "unfit", errors };
    return { verbatim: null, values };
  }

  /** The first link on the way to `folder` from /, as `{ path, target }`, or null. Never follows one. */
  async function linkOnTheWay(folder) {
    let current = "/";
    for (const part of folder.split("/").filter(Boolean)) {
      current = path.posix.join(current, part);
      const info = await lstat(current).catch(() => null);
      if (!info) return null;
      if (info.isSymbolicLink()) return { path: current, target: await readlink(current).catch(() => "somewhere else") };
    }
    return null;
  }

  /**
   * Why the data folders saved settings point an app at cannot be used, as an install or a settings
   * change would refuse them (sweep 4, writeProject's checkedDataFolders): not a clean absolute path,
   * a `..` on the way, a protected system location, a link anywhere on the way, or a real location
   * that is not the one named. Empty when they can. A restore takes these from boxpilot.json in the
   * backup, which is only as trustworthy as whoever last held it, starts the app on them without a
   * deploy, and every later deploy mounts them. The manifest's own defaults are checked for links too
   * (R5S2-1); the system mounts a manifest declares by name (Docker's socket, /proc) are not folders
   * of data and are left alone, as a deploy leaves them.
   */
  async function dataFolderProblems(manifest, storedValues) {
    const chosen = sanitizeStoredValues(manifest, storedValues ?? {}).volumes;
    const problems = [];
    for (const volume of manifest.volumes) {
      if (!volume.hostPath) continue;
      const value = volume.configurable && Object.hasOwn(chosen, volume.id) ? chosen[volume.id] : volume.hostPath;
      const label = volume.label ?? volume.id;
      if (value !== volume.hostPath) {
        const error = resolveValues(manifest, { volumes: { [volume.id]: value } }).errors.find((entry) => entry.startsWith(`values.volumes.${volume.id}:`));
        if (error) { problems.push(`${label} is set to ${JSON.stringify(String(value).slice(0, 200))}, which ${error.replace(/^values\.volumes\.[^:]+:\s*/, "")}`); continue; }
      }
      if (isDeniedHostPath(value)) continue;
      const folder = value.replace(/\/+$/, "") || "/";
      const link = await linkOnTheWay(folder);
      if (link) { problems.push(`${label} is set to ${folder}, and ${link.path} on the way there is a link to ${link.target}`); continue; }
      const real = await resolveExisting(folder, { realpath: realpathOf });
      if (isDeniedHostPath(real)) problems.push(`${label} is set to ${folder}, which is ${real} on this server, a protected system location`);
      else if (real !== path.resolve(folder)) problems.push(`${label} is set to ${folder}, which is ${real} on this server: a link on the way leads somewhere else`);
    }
    return problems;
  }

  /** A path as the compose file names it: POSIX, and absolute (a Windows test run's C:\ becomes /C:/). */
  const posixPath = (value) => {
    const forward = value.split(path.sep).join("/");
    return forward.startsWith("/") ? forward : `/${forward}`;
  };

  /** The data folders saved settings point the app at (the catalog's default where they name none). */
  function chosenDataFolders(manifest, state) {
    const chosen = sanitizeStoredValues(manifest, state && typeof state === "object" ? state.values ?? {} : {}).volumes;
    return manifest.volumes.filter((volume) => volume.configurable && volume.hostPath).map((volume) => chosen[volume.id] ?? volume.hostPath).filter((folder) => typeof folder === "string" && folder.startsWith("/"));
  }

  /**
   * What a compose file mounts from the app's own folder that is a link in what the backup unpacked
   * (`staged`): `./data` there pointing at `/` is mounted as `/`, since Docker follows it. Listed as
   * powerful settings, like a mount of what it points at.
   */
  async function linkedAppFolderMounts(compose, manifest, roots, staged) {
    const findings = [];
    for (const mount of appFolderMounts(compose, { manifest, managedRoots: roots })) {
      const parts = path.posix.relative(roots[0], mount.path).split("/").filter(Boolean);
      let current = staged;
      for (const [index, part] of parts.entries()) {
        current = path.join(current, part);
        const info = await lstat(current).catch(() => null);
        if (!info) break;
        if (!info.isSymbolicLink()) continue;
        const target = await readlink(current).catch(() => "somewhere else");
        findings.push({ service: mount.service, setting: mount.setting, value: mount.shown, detail: `mounts ${parts.slice(0, index + 1).join("/")} from the app's folder, which in this backup is a link to ${target}`, system: true });
        break;
      }
    }
    return findings;
  }

  /**
   * What a backup's project would do if restored (sweep 4): whether its compose file would be
   * started exactly as archived (`verbatim`, `reason`), every setting in it that reaches past what
   * the catalog grants the app (`findings`, catalog/compose-review.mjs), the file's `sha256`, and
   * whether this server already runs that same file (`sameAsRunning`), in which case restoring it
   * grants nothing new. `folderProblems` are data folders an install would refuse.
   *
   * `files` are the archive's compose.yaml, boxpilot.json and .env as text (null when absent);
   * `staged`, when the archive has been unpacked, is where, so the app-folder paths the file mounts
   * can be checked for links. Nothing here is returned to anyone but the helper's caller: no file
   * contents, no secrets.
   */
  async function reviewArchivedProject(manifest, { compose = null, stateText = null, envText = null } = {}, { staged = null } = {}) {
    let state = null;
    try { state = stateText ? JSON.parse(stateText) : null; } catch { state = null; }
    const folderProblems = await dataFolderProblems(manifest, state && typeof state === "object" ? state.values : null);
    const fit = archivedSettingsFit(manifest, state, parseEnvFile(envText ?? ""));
    const result = { verbatim: Boolean(fit.verbatim), reason: fit.verbatim ?? null, folderProblems, findings: [], sha256: null, sameAsRunning: false };
    if (typeof compose !== "string" || !compose.trim()) return result;
    const roots = [posixPath(dirFor(manifest.id)), ...chosenDataFolders(manifest, state)];
    const findings = powerfulComposeSettings(compose, { manifest, appId: manifest.id, managedRoots: roots });
    if (staged) findings.push(...await linkedAppFolderMounts(compose, manifest, roots, staged));
    // The app as it runs now, before anything is replaced. A setting a variable decides is the same
    // only when the .env that decides it is the same too.
    const running = await readFileWithoutFollowing(path.join(dirFor(manifest.id), "compose.yaml")).catch(() => null);
    const runningEnv = findings.some((finding) => finding.variable) ? await readFileWithoutFollowing(path.join(dirFor(manifest.id), ".env")).catch(() => null) : null;
    const sameAsRunning = sameCompose(compose, running) && (!findings.some((finding) => finding.variable) || sameCompose(envText ?? "", runningEnv ?? ""));
    return { ...result, findings, sha256: composeSha256(compose), sameAsRunning };
  }

  /** What the review says, for the restore dialogs: the review and whether the restore needs `allowCompose`. */
  function reviewSummary(manifest, review) {
    const refused = review.verbatim ? review.findings.filter((finding) => finding.refuse) : [];
    const powerful = review.verbatim ? review.findings.filter((finding) => !finding.refuse) : [];
    const refusals = [...review.folderProblems, ...refused.map((finding) => composeFindingsText([finding]))];
    return {
      id: manifest.id, name: manifest.name, verbatim: review.verbatim, reason: review.reason,
      findings: powerful, refusals, sha256: review.verbatim ? review.sha256 : null, sameAsRunning: review.sameAsRunning,
      needsAllow: refusals.length === 0 && powerful.length > 0 && !review.sameAsRunning,
    };
  }

  const verbatimWhy = { edited: "it was edited by hand", "no-settings": "the backup holds no saved settings to write it again from", unfit: "its saved settings no longer fit the catalog" };

  /**
   * The restore's gate on a compose file it is about to start exactly as archived (sweep 4). Nothing
   * to say when it grants nothing past the catalog, or this server already runs that very file. A
   * file that pulls in others, or does not parse, is refused whatever was allowed. Otherwise it is
   * refused unless `allowCompose` is its sha256: the restore dialogs list these settings and a
   * typed confirmation stages the restore with that hash. Returns the warning an allowed one leaves.
   */
  function composeGate(manifest, review, allowCompose) {
    const why = verbatimWhy[review.reason] ?? "it could not be written again from the catalog";
    const refused = review.findings.filter((finding) => finding.refuse);
    if (refused.length) throw Object.assign(new Error(`${manifest.name} was not restored; nothing was changed. Its compose file would be started exactly as it was backed up, since ${why}, and ${composeFindingsText(refused)}, so BoxPilot cannot tell what it would start.`), { code: "compose_refused" });
    if (!review.findings.length || review.sameAsRunning) return null;
    const list = composeFindingsText(review.findings);
    if (allowCompose && allowCompose === review.sha256) return `${manifest.name}'s compose file was started exactly as it was backed up, with the settings you allowed: ${list}.`;
    const next = allowCompose
      ? "It is not the compose file that was allowed: the backup has changed since it was reviewed, so review it again."
      : "To start it anyway, allow these settings in the restore dialog, which lists them.";
    throw Object.assign(new Error(`${manifest.name} was not restored; nothing was changed. Its compose file would be started exactly as it was backed up, since ${why}, and it gives ${manifest.name} more than the catalog does: ${list}. ${next} (compose sha256 ${review.sha256})`), { code: "compose_not_allowed" });
  }

  /** Why a restore was refused for the data folders a backup's settings name (dataFolderProblems). */
  const folderWords = (manifest, problems, what = manifest.name) => `${what} was not restored; nothing was changed. The backup's settings point ${manifest.name} at data folders an install would refuse: ${problems.join("; ")}.`;

  /**
   * The review of an app data archive at `archive` without unpacking it (archive-members.mjs): for
   * the restore dialogs, and a machine snapshot's check before it changes anything. A preview: the
   * restore checks what it actually unpacked.
   */
  async function reviewArchive({ id, archive }) {
    const manifest = await ensureManifest(id);
    const members = await readArchiveMembers(archive, ["compose.yaml", "boxpilot.json", ".env"], { maxBytes: 1024 * 1024 });
    const text = (name) => (members.has(name) ? members.get(name).toString("utf8") : null);
    return reviewSummary(manifest, await reviewArchivedProject(manifest, { compose: text("compose.yaml"), stateText: text("boxpilot.json"), envText: text(".env") }));
  }

  /** A machine snapshot's settings for one app, checked before the snapshot restore changes anything (dataFolderProblems). */
  async function dataFoldersRefused({ id, values }) {
    return dataFolderProblems(await ensureManifest(id), values);
  }

  /** app.backup.review: what restoring this backup would start, before it is restored. */
  async function reviewAppBackup({ id, backup: backupName }) {
    await ensureManifest(id);
    return { backup: backupName, ...await readingArchive(id, backupName, (artifact) => reviewArchive({ id, archive: artifact })) };
  }

  /**
   * The compose project of a backup unpacked into `directory`, written again for this server.
   *
   * A backup's compose file carries the server it was taken on: the tailnet address every
   * `tailnet: address` port binds, device paths, a GPU reservation. Started as it was on a rebuilt
   * server or a node that re-joined Tailscale, `up` failed with "cannot assign requested address"
   * and the app was left down. So it is written again from the backup's own saved settings, as
   * Reinstall writes a missing one, on the images the backup's compose file ran (the data in it was
   * written by those, a sidecar's database included), with the devices this server's compose file
   * names (the web process resolved those; this process has no real /dev), else the backup's.
   *
   * A compose file edited by hand is the owner's own and is kept as it is, with a warning; so is one
   * whose saved settings no longer fit the catalog. Throws when this server cannot take the
   * settings (tailnet only with no tailnet address, a device it does not have).
   * Returns `{ rendered, values }` when it wrote the project again, and `warning` when it did not.
   */
  async function projectForThisServer(manifest, directory, archivedCompose, { progress = null } = {}) {
    const state = await readFileWithoutFollowing(path.join(directory, "boxpilot.json")).then(JSON.parse).catch(() => null);
    const existingEnv = parseEnvFile(await readFileWithoutFollowing(path.join(directory, ".env")).catch(() => ""));
    const fit = archivedSettingsFit(manifest, state, existingEnv);
    if (fit.verbatim === "no-settings") return { rendered: null };
    if (fit.verbatim === "edited") return { rendered: null, warning: `${manifest.name}'s compose file was edited by hand, so it was restored exactly as it was backed up. If it names an address, a device or a GPU this server does not have, ${manifest.name} will not start until it is edited again.` };
    if (fit.verbatim === "unfit") return { rendered: null, warning: `${manifest.name}'s settings in this backup no longer fit the catalog (${fit.errors.join("; ")}), so its compose file was restored exactly as it was backed up.` };
    const { values } = fit;
    const ran = deployedImages(archivedCompose);
    const foreign = Object.entries(ran).filter(([service, reference]) => {
      const catalog = service === manifest.id ? manifest.image.reference : (manifest.sidecars ?? []).find((sidecar) => sidecar.id === service)?.image;
      return catalog && !catalogImagePin(reference, catalog, service === manifest.id ? manifest.image.formerRepositories : []);
    });
    const pinned = {
      ...manifest,
      image: { ...manifest.image, reference: catalogImagePin(ran[manifest.id], manifest.image.reference, manifest.image.formerRepositories) ?? catalogImagePin(state.image?.reference, manifest.image.reference, manifest.image.formerRepositories) ?? manifest.image.reference },
      sidecars: (manifest.sidecars ?? []).map((sidecar) => (catalogImagePin(ran[sidecar.id], sidecar.image) ? { ...sidecar, image: ran[sidecar.id] } : sidecar)),
    };
    // Named with the image that is used instead: when the catalog moved the app to another repository,
    // that image's tag can be a newer release than the one that wrote the data.
    for (const [service, reference] of foreign) {
      const used = service === manifest.id ? pinned.image.reference : pinned.sidecars.find((sidecar) => sidecar.id === service)?.image;
      progress?.(`The backup ran ${service} on ${reference}, which is not from ${manifest.name}'s catalog repository; it is restored on ${used}, which may be a different release than the one that wrote this data`, "stderr");
    }
    const current = await readFileWithoutFollowing(path.join(dirFor(manifest.id), "compose.yaml")).catch(() => null);
    const rendered = await renderProject(pinned, values, { existingEnv, devices: composeDevices(current ?? archivedCompose) });
    // Only these two files. The folders a backup leaves out (downloaded models, a cache) and the
    // config files the manifest ships are carried over from the app folder the restore replaces,
    // and only where the unpacked backup has none: made here, empty, they stood in for the real ones.
    // `directory` is the unpacked archive, so any of these names may be a link it planted (to
    // /etc/cron.d/x, to BoxPilot's own code): each is removed, never followed, and the new file is
    // created exclusively and renamed into place (replaceFileWithoutFollowing).
    const names = [".env", "compose.yaml"];
    for (const name of names) for (const entry of [name, `${name}.tmp`]) await rm(path.join(directory, entry), { recursive: true, force: true });
    for (const [name, content] of [[".env", rendered.envFile], ["compose.yaml", rendered.composeYaml]]) {
      await replaceFileWithoutFollowing(path.join(directory, name), content, { mode: 0o600 });
    }
    if (rendered.composeYaml !== archivedCompose) progress?.(`Wrote ${manifest.name}'s compose file again from the settings in the backup, for this server's addresses and devices, on ${pinned.image.reference}`, "stdout");
    return { rendered, values };
  }

  /**
   * The archive a restore reads, in this server's store and checked against its record: the one here,
   * or the backup drive's copy (M91) when there is none here or the one here is damaged (B5: the good
   * copy of the same name was never tried). `undo` takes away a copy brought in, for a restore that
   * then refuses: one said "Nothing was changed" and left the archive on a disk without room (B4).
   */
  async function archiveForRestore(id, backupName, progress) {
    const { backupDirectory, artifact } = backupArtifactFor(id, backupName);
    const recordPath = path.join(backupDirectory, backupName.replace(/\.tar\.gz$/, ".json"));
    const onDrive = path.join(mirrorDirFor(id), backupName);
    const isFile = async (file) => Boolean((await lstat(file).catch(() => null))?.isFile());
    const bring = async () => {
      const { size } = await lstat(onDrive);
      const free = await freeBytesOf(path.resolve(backupRoot)).catch(() => null);
      if (free !== null && free < size + restoreReserveBytes) throw new Error(`${backupName} is on the backup drive, and this server has no room to copy it here: it is ${Math.ceil(size / 1024 ** 2)} MiB and ${Math.floor(free / 1024 ** 2)} MiB are free. Nothing was changed.`);
      progress?.(`Copying ${backupName} from the backup drive...`, "stdout");
      await copyArchiveIn(mirrorDirFor(id), path.resolve(backupRoot), id, backupName);
    };
    const damaged = async () => {
      let meta = null;
      try { meta = JSON.parse(await readFile(recordPath, "utf8")); } catch { meta = null; }
      if (!meta?.checksumSha256) return false;
      progress?.("Verifying the backup checksum...", "stdout");
      return (await sha256File(artifact)) !== meta.checksumSha256;
    };
    const here = await isFile(artifact);
    if (!here && await isFile(onDrive)) await bring();
    await stat(artifact).catch(() => { throw new Error(`Backup ${backupName} does not exist`); });
    if (await damaged()) {
      const refusal = `Backup ${backupName} failed its checksum; it may be damaged. Nothing was changed.`;
      if (!here || !(await isFile(onDrive))) throw new Error(refusal);
      const other = await notACopyOnDrive(id, backupName);
      if (other) throw new Error(`${refusal} ${other}`);
      progress?.(`${backupName} on this server failed its checksum; the backup drive has a copy of it`, "stderr");
      // Copied beside it, checked against the drive's own record, and only then put in its place.
      await bring().catch((error) => { throw new Error(`${refusal} The copy on the backup drive could not be used either: ${error.message}`); });
      if (await damaged()) throw new Error(refusal);
    }
    return { artifact, undo: async () => { if (!here) for (const file of [artifact, recordPath]) await rm(file, { force: true }); } };
  }

  /** Restore a backup over the app directory: checksum check, extract, port check, safety backup, stop, swap, start. */
  async function restoreAppBackup({ id, backup: backupName, allowCompose = null }, { progress = null } = {}) {
    const manifest = await ensureManifest(id);
    if (typeof backupName !== "string" || !backupNamePattern.test(backupName)) throw new Error("Backup name is invalid");
    const kept = keptOutOfBackup(manifest);
    const live = dirFor(id);
    const staged = `${live}.restoring`;
    const displaced = `${live}.replaced`;
    for (const candidate of [staged, displaced]) {
      const existing = await lstat(candidate).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
      if (existing) throw new Error(`An earlier restore left ${path.basename(candidate)}. Preserve it and review the restore job before trying again; it may contain the only original data.`);
    }
    const { artifact, undo } = await archiveForRestore(id, backupName, progress);
    // Extract beside the app and swap, so the result is the backup and nothing else. Unpacking over
    // the live directory would leave every file written since — for a database that means old control
    // files next to newer WAL segments, which is neither the backup nor the present state.
    // A data archive can have come from a drive or a mirror (a machine snapshot copies it in).
    await assertArchiveFits({ run: runCommand, tarBinary, artifactPath: artifact, directory: path.dirname(staged), reserveBytes: restoreReserveBytes, free: freeBytesOf, what: `Backup ${backupName}` }).catch(async (error) => { await undo(); throw error; });
    await mkdir(staged, { mode: 0o700 });
    progress?.(`$ tar -xzf ${backupName}`, "stdout");
    // Everything inside keeps the archive's owners and modes, which container users need.
    const extract = await runCommand(tarBinary, ["-xzf", artifact, "-C", staged], { timeout: 60 * 60_000, maxBuffer: 4 * 1024 * 1024 });
    if (!extract.ok) {
      await rm(staged, { recursive: true, force: true });
      await undo();
      throw new Error(`tar extraction failed: ${extract.stderr.split("\n").slice(-2).join(" ")}. The live application directory was not replaced.`);
    }
    // An archive's "./" entry gives the folder it is unpacked into its own mode and owner (0777, say),
    // and becomes the app folder: it is set back to what BoxPilot made. (--no-overwrite-dir would
    // also skip the owners of folders an archive lists after their files.)
    await chmod(staged, 0o700);
    if (typeof process.getuid === "function") await lchown(staged, process.getuid(), process.getgid?.() ?? process.getuid());
    // The backup's compose file is what `up` binds, and the app may have moved since it was written
    // (to tailnet only, with Serve now holding its old port on the tailnet address). Asked before
    // anything is stopped: found by `up` instead, the app was left down with "address already in
    // use", and the .replaced folder it left refused every retry.
    let ports;
    let deployed = { rendered: null };
    // The compose file `up` will start, as the port checks see it.
    let starting = "";
    const warnings = [];
    try {
      // Names BoxPilot only writes under and renames away, and the marker of a backup in progress:
      // nothing a restore brings back, and a link at one would be written through. Then refuse a
      // backup with a link where BoxPilot writes (linksWhereBoxPilotWrites), before anything stops.
      for (const name of scratchFileNames) await rm(path.join(staged, name), { recursive: true, force: true });
      const planted = await linksWhereBoxPilotWrites(staged, manifest);
      if (planted.length) throw new Error(plantedWords(manifest, planted));
      // Set-id bits off every file, and pipes, sockets and devices out of the tree (settleUnpacked).
      const unpacked = await settleUnpacked(staged, progress);
      if (unpacked.removed.length) warnings.push(specialFilesWords(unpacked.removed));
      // The project's own files, which every later deploy reads and `up` starts, as new files of their
      // own with the archived content (R5S2-2): whatever else the archive did, nothing in the data a
      // container writes can be the same file as these. What the checks below read, and the compose
      // gate hashes, is then exactly what is started.
      for (const name of ["boxpilot.json", "compose.yaml", ".env"]) {
        const content = await readFileWithoutFollowing(path.join(staged, name), { encoding: null }).catch(() => null);
        if (content !== null) await replaceFileWithoutFollowing(path.join(staged, name), content, { mode: 0o600 });
      }
      const stagedCompose = path.join(staged, "compose.yaml");
      let project = (await lstat(stagedCompose).catch(() => null))?.isFile() ? await readFile(stagedCompose, "utf8") : "";
      // What the backup's settings point the app at, and what its compose file would hand the
      // containers if it is started as archived, checked before anything stops (sweep 4).
      const unpackedText = (name) => readFileWithoutFollowing(path.join(staged, name)).catch(() => null);
      const review = await reviewArchivedProject(manifest, { compose: project, stateText: await unpackedText("boxpilot.json"), envText: await unpackedText(".env") }, { staged });
      if (review.folderProblems.length) throw new Error(folderWords(manifest, review.folderProblems));
      // Written again for this server first: the port check and `up` are of what will be started.
      if (project) {
        try {
          deployed = await projectForThisServer(manifest, staged, project, { progress });
        } catch (error) {
          throw keepTimeout(error, new Error(`${manifest.name} was not restored; nothing was changed. ${error.message}`));
        }
        if (deployed.warning) { warnings.push(deployed.warning); progress?.(deployed.warning, "stderr"); }
        if (deployed.rendered) project = deployed.rendered.composeYaml;
        else {
          // Started exactly as archived: only what this server already runs, or what the owner allowed.
          const allowed = composeGate(manifest, review, allowCompose);
          if (allowed) { warnings.push(allowed); progress?.(allowed, "stderr"); }
        }
      }
      starting = project;
      ports = await assertPortsFree(manifest, project, { progress, refused: `${manifest.name} was not restored; nothing was changed.` });
    } catch (error) {
      await rm(staged, { recursive: true, force: true });
      await undo();
      throw error;
    }
    // Taken only now, with nothing left to refuse: it stops and starts the app and counts toward the
    // newest few an app keeps, so one taken before a refusal that says "nothing was changed" was a
    // change, and a few retries pushed the very archive being restored out at the next prune.
    let safetyBackupSaved = false;
    let safetyArtifact = null;
    try {
      progress?.("Taking a safety backup of the current state first...", "stdout");
      const safety = await backup({ id, keep: null, safetyCopy: { restoring: backupName } }, { progress });
      safetyBackupSaved = true;
      safetyArtifact = safety.artifact;
      progress?.(`Current state saved as ${safety.artifact}`, "stdout");
    } catch (error) {
      progress?.(`Safety backup failed (${error.message}); the original directory will be retained after the restore`, "stderr");
    }
    // Asked again (R5B3-3): the safety copy had the app stopped for a while, and a program waiting
    // for one of its ports (Serve retrying, a restart elsewhere) could take it then. Found by `up`
    // after the swap instead, the app was left down and the .replaced folder refused every retry.
    try {
      ports = await assertPortsFree(manifest, starting, { progress, refused: safetyArtifact ? `${manifest.name} was not restored; its current state was saved as ${safetyArtifact} first, and nothing else was changed.` : `${manifest.name} was not restored.` });
    } catch (error) {
      await rm(staged, { recursive: true, force: true });
      throw error;
    }
    const status = await containerStatus(id);
    if (status.running) {
      const stop = await compose(id, ["stop"], { timeout: stopBudgetMs(manifest), progress });
      if (!stop.ok) {
        await rm(staged, { recursive: true, force: true });
        throw new Error(`docker compose stop failed: ${redact(stop.stderr).split("\n").slice(-3).join(" ")}. The live application directory was not replaced.`);
      }
    }
    if (await stat(live).then(() => true, () => false)) await rename(live, displaced);
    try {
      await rename(staged, live);
    } catch (error) {
      // Put the app back exactly as it was rather than leaving it with no directory at all.
      let recovered = false;
      if (await stat(displaced).then(() => true, () => false)) recovered = await rename(displaced, live).then(() => true, () => false);
      await rm(staged, { recursive: true, force: true });
      throw new Error(`Could not swap in the restored files (${error.message}). ${recovered ? "The original directory was put back; check whether the app needs starting." : "The original may remain in the .replaced directory; preserve it and inspect before retrying."}`);
    }
    // What the archive leaves out on purpose comes across from the folder it replaced
    // (keptOutOfBackup). Swapping the archive in alone deleted the downloaded models, the export
    // folder and the mailbox with the old folder, and left Docker to make a directory where
    // Prometheus's config file belongs. Moved, not copied (models can be most of a disk), and moved
    // back if the restored app does not come up, so .replaced is always the whole original.
    const carried = [];
    // Each move back is recorded (M73): one that failed was ignored, and the error still told the
    // owner .replaced held the whole original while part of it sat in the restored folder.
    /** @returns {Promise<string[]>} what could not be moved back, still in the restored folder */
    const putBack = async () => {
      const stranded = [];
      for (const relative of [...carried].reverse()) await rename(path.join(live, relative), path.join(displaced, relative)).catch(() => { stranded.push(relative); });
      return stranded;
    };
    /** @param {string[]} stranded */
    const strandedNote = (stranded) => stranded.length
      ? ` ${stranded.join(", ")} could not be moved back into ${path.basename(displaced)} and ${stranded.length === 1 ? "is" : "are"} still in ${live}; preserve ${stranded.length === 1 ? "it" : "them"} too.`
      : "";
    if (await lstat(displaced).then(() => true, () => false)) {
      const linked = [];
      const refusedLinks = [];
      const carriedLinks = [];
      for (const relative of kept.all) {
        if ((await entryAt(displaced, relative)) !== "present") continue;
        const here = await entryAt(live, relative);
        if (here === "present") continue;   // an older backup that did hold it: the archive's copy stands
        // A link there is carried only at a folder backups leave out (R5B3-4), and only when where it
        // leads is somewhere an install would let the owner choose (ownersLinkRefusal). One at a file
        // BoxPilot writes, or one leading into a protected place (left by a backup restored before
        // links were refused), stays behind: Docker would mount, and the next deploy write through,
        // whatever it names.
        if ((await lstat(path.join(displaced, relative))).isSymbolicLink()) {
          if (!kept.folders.includes(relative)) { linked.push(relative); continue; }
          const refusal = await ownersLinkRefusal(path.join(displaced, relative));
          if (refusal) { refusedLinks.push(`${relative} is a link to ${refusal}`); continue; }
          carriedLinks.push(relative);
        }
        try {
          if (here === "unsafe") throw new Error("a link or a file in the restored folder stands in its way");
          await placeWithoutFollowing(path.join(displaced, relative), live, relative, path.join(displaced, ".boxpilot-aside"));
          carried.push(relative);
        } catch (error) {
          const stranded = await putBack();
          throw new Error(`Restored the files, but could not keep ${relative} from the app folder (${error.message}), so ${manifest.name} was not started. The original directory remains in ${path.basename(displaced)}; preserve it.${strandedNote(stranded)}`);
        }
      }
      if (carried.length) progress?.(`Kept from the app folder, as backups leave them out: ${carried.join(", ")}${carriedLinks.length ? ` (${carriedLinks.join(", ")} as the link${carriedLinks.length === 1 ? "" : "s"} you made)` : ""}`, "stdout");
      if (linked.length) {
        const warning = `Not kept from the app folder: ${linked.join(", ")} ${linked.length === 1 ? "is a link" : "are links"} there, and BoxPilot does not bring a link back where it writes ${manifest.name}'s files as root. What ${linked.length === 1 ? "it points" : "they point"} at is left as it is.`;
        warnings.push(warning);
        progress?.(warning, "stderr");
      }
      if (refusedLinks.length) {
        const warning = `Not kept from the app folder: ${refusedLinks.join("; ")}, which BoxPilot does not mount into ${manifest.name}. What ${refusedLinks.length === 1 ? "it points" : "they point"} at is left as it is; ${manifest.name} starts with ${refusedLinks.length === 1 ? "that folder" : "those folders"} empty.`;
        warnings.push(warning);
        progress?.(warning, "stderr");
      }
    }
    const missing = [];
    for (const relative of kept.files) if ((await entryAt(live, relative)) === "absent") missing.push(relative);
    if (missing.length) progress?.(`${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} in neither the backup nor the app folder; ${manifest.name} may not start without ${missing.length === 1 ? "it" : "them"}`, "stderr");
    const up = await compose(id, ["up", "--detach", "--remove-orphans"], { timeout: 15 * 60_000, progress });
    if (!up.ok) {
      const stranded = await putBack();
      throw new Error(`The files were restored, but ${manifest.name} would not start: ${redact(up.stderr).split("\n").filter(Boolean).slice(-4).join(" ")}. Its folder as it was before the restore is kept beside it as ${path.basename(displaced)}.${strandedNote(stranded)}`);
    }
    let healthy;
    try { healthy = await waitHealthy(manifest, progress); }
    catch (error) {
      const stranded = await putBack();
      throw new Error(`${error.message}. Preserve ${path.basename(displaced)}; it holds the original directory when one existed.${strandedNote(stranded)}`);
    }
    if (safetyBackupSaved) await rm(displaced, { recursive: true, force: true });
    const retainedOriginal = !safetyBackupSaved && await lstat(displaced).then(() => true, () => false);
    if (retainedOriginal) progress?.(`Restore passed its health check. ${path.basename(displaced)} was retained because no safety backup was saved.`, "stderr");
    warnings.push(...(ports?.warnings ?? []));
    return {
      restored: true, id, name: manifest.name, backup: backupName, image: healthy.image, health: healthy.health, retainedOriginal,
      // Who can reach it and on which ports, as written for this server: a snapshot restore publishes
      // a tailnet-only app's web ports with Tailscale Serve from these.
      ...(deployed.rendered ? { exposure: deployed.values.exposure ?? "lan", hostPorts: deployed.rendered.hostPorts } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  function backupArtifactFor(id, backupName) {
    if (typeof backupName !== "string" || !backupNamePattern.test(backupName)) throw new Error("Backup name is invalid");
    return { backupDirectory: backupDirFor(id), artifact: path.join(backupDirFor(id), backupName) };
  }

  /**
   * `tar -tzv` listing of one backup: relative path, size, and kind, at most `limit` of them.
   * `filter` keeps the paths that contain it (any case), and `path` the one with exactly that path.
   *
   * Streamed a line at a time (R5B3-6): buffered whole, a backup with a large photo library or mail
   * store overflowed the 64 MB cap and failed "maxBuffer exceeded", and only the first 5000 names
   * ever reached the dialog, so its filter could not find a file past them. The archive is read to
   * the end whatever the limit, so `matched` says how many there were and `truncated` whether more
   * matched than came back.
   */
  async function listAppBackupFiles({ id, backup: backupName, limit = 5000, filter = null, path: exactPath = null }) {
    await ensureManifest(id);
    backupArtifactFor(id, backupName);   // the name is checked first
    const needle = typeof filter === "string" && filter.trim() ? filter.trim().toLowerCase() : null;
    const { files, matched } = await readingArchive(id, backupName, (artifact) => archiveFiles(artifact, { limit, needle, exactPath }));
    return { id, backup: backupName, files, truncated: matched > files.length, matched, ...(needle !== null ? { filter: needle } : {}) };
  }

  /** The files of an archive that match, at most `limit` of them, and how many match in all. */
  async function archiveFiles(artifact, { limit, needle, exactPath }) {
    const files = [];
    let matched = 0;
    // GNU tar: "mode owner/group size YYYY-MM-DD HH:MM name"; bsdtar: "mode links owner group size Mon DD HH:MM|YYYY name".
    const gnu = /^([-dlcbps][rwxsStT-]{9})\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/;
    const bsd = /^([-dlcbps][rwxsStT-]{9})\s+\d+\s+\S+\s+\S+\s+(\d+)\s+[A-Za-z]{3}\s+\d{1,2}\s+(?:\d{2}:\d{2}|\d{4})\s+(.+)$/;
    const listing = await runCommand(tarBinary, ["-tzvf", artifact], {
      timeout: 10 * 60_000,
      onLine: (line, stream) => {
        if (stream !== "stdout") return;   // tar warns on stderr; a warning is not an archive member
        const match = String(line ?? "").match(gnu) ?? String(line ?? "").match(bsd);
        if (!match) return;
        const relative = match[3].replace(/ -> .*$/, "").replace(/^\.\//, "").replace(/\/$/, "");
        if (!relative || relative === ".") return;
        if (exactPath !== null ? relative !== exactPath : needle !== null && !relative.toLowerCase().includes(needle)) return;
        matched += 1;
        if (files.length < limit) files.push({ path: relative, sizeBytes: Number(match[2]), type: match[1].startsWith("d") ? "directory" : match[1].startsWith("l") ? "link" : "file" });
      },
    });
    if (!listing.ok) throw new Error(`Could not read the archive: ${listing.stderr.split("\n").slice(-2).join(" ")}`);
    return { files, matched };
  }

  /**
   * Move `source` to `base/relativePath` without ever resolving a symlink on the way. Every folder
   * between base and the destination must be a real directory (missing ones are created one level
   * at a time); the destination itself, whatever it is, is moved aside to `aside` rather than
   * written through, and put back if the move fails.
   */
  async function placeWithoutFollowing(source, base, relativePath, aside) {
    const parts = relativePath.split("/");
    let current = base;
    for (const part of ["", ...parts.slice(0, -1)]) {
      current = part ? path.join(current, part) : current;
      const info = await lstat(current).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
      if (!info) { await mkdir(current, { mode: 0o755 }); continue; }
      if (info.isSymbolicLink()) throw new Error(`${path.relative(base, current) || "The app folder"} is a symbolic link; restoring through it could write outside the app, so nothing was restored`);
      if (!info.isDirectory()) throw new Error(`${path.relative(base, current)} is not a folder, so ${relativePath} cannot be restored inside it`);
    }
    const target = path.join(base, relativePath);
    const displaced = await lstat(target).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error; });
    if (displaced) await rename(target, aside);
    try {
      await rename(source, target);
    } catch (error) {
      if (displaced) await rename(aside, target).catch(() => {});
      throw error;
    }
  }

  /** Restore one path (file or directory) from a backup after a checkpoint; everything else stays as it is. */
  async function restoreAppBackupPath({ id, backup: backupName, path: relativePath }, { progress = null } = {}) {
    const manifest = await ensureManifest(id);
    backupArtifactFor(id, backupName);
    if (typeof relativePath !== "string" || !relativePath || relativePath.startsWith("/") || relativePath.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("Path must be a relative path inside the backup");
    // Looked for before an archive only the backup drive has is copied here.
    const listing = await listAppBackupFiles({ id, backup: backupName, path: relativePath, limit: 1 });
    const member = listing.files.find((entry) => entry.path === relativePath);
    if (!member) throw new Error(`${relativePath} is not in ${backupName}`);
    const { artifact, undo } = await archiveForRestore(id, backupName, progress);
    await assertArchiveFits({ run: runCommand, tarBinary, artifactPath: artifact, directory: path.dirname(dirFor(id)), members: [relativePath], reserveBytes: restoreReserveBytes, free: freeBytesOf, what: `${relativePath} in ${backupName}` }).catch(async (error) => { await undo(); throw error; });
    const saved = await checkpoint({ id, reason: "file restore", preserve: backupName }, { progress });
    const status = await containerStatus(id);
    if (status.running) {
      const stop = await compose(id, ["stop"], { timeout: stopBudgetMs(manifest), progress });
      if (!stop.ok) throw new Error(`docker compose stop failed: ${redact(stop.stderr).split("\n").slice(-3).join(" ")}`);
    }
    // Extract into a fresh folder of our own, never into the live one: tar runs as root and follows a
    // directory symlink it finds on the way, and a container can plant one in its own volume
    // (data/config -> /etc). The result is then moved into place one checked component at a time.
    const live = dirFor(id);
    const staged = `${live}.restoring-path`;
    let failure = null;
    const warnings = [];
    try {
      await rm(staged, { recursive: true, force: true });
      await mkdir(staged, { mode: 0o700 });
      progress?.(`$ tar -xzf ${backupName} ${relativePath}`, "stdout");
      // "--" before the member name (M50): one starting with "-" would be read as an option.
      const extract = await runCommand(tarBinary, ["-xzf", artifact, "-C", staged, "--", relativePath], { timeout: 60 * 60_000, maxBuffer: 4 * 1024 * 1024 });
      if (!extract.ok) throw new Error(`${relativePath} could not be read out of ${backupName}: ${extract.stderr.split("\n").filter(Boolean).slice(-2).join(" ") || "no reason given"}. Nothing in ${manifest.name}'s folder was changed; the backup taken just before, ${saved.artifact}, holds it as it was.`);
      const planted = await linksWhereBoxPilotWrites(staged, manifest);
      if (planted.length) throw new Error(plantedWords(manifest, planted, relativePath));
      const unpacked = await settleUnpacked(staged, progress);
      if (unpacked.removed.length) warnings.push(specialFilesWords(unpacked.removed));
      // Settings or a compose file brought back on their own are what every later deploy, start and
      // update goes by, so they are checked as a whole restore checks them (sweep 4).
      const liveText = (name) => readFileWithoutFollowing(path.join(live, name)).catch(() => null);
      if (relativePath === "boxpilot.json") {
        let state = null;
        try { state = JSON.parse(await readFileWithoutFollowing(path.join(staged, "boxpilot.json"))); } catch { state = null; }
        const problems = await dataFolderProblems(manifest, state && typeof state === "object" ? state.values : null);
        if (problems.length) throw new Error(folderWords(manifest, problems, relativePath));
      }
      if (relativePath === "compose.yaml") {
        const compose = await readFileWithoutFollowing(path.join(staged, "compose.yaml")).catch(() => null);
        const review = compose === null ? null : await reviewArchivedProject(manifest, { compose, stateText: await liveText("boxpilot.json"), envText: await liveText(".env") }, { staged: live });
        const refused = review?.findings.some((finding) => finding.refuse);
        if (review && (refused || (review.findings.length && !review.sameAsRunning))) {
          throw new Error(`compose.yaml was not restored; nothing was changed. ${manifest.name} would be started with it exactly as it is, and ${refused ? composeFindingsText(review.findings.filter((finding) => finding.refuse)) : `it gives ${manifest.name} more than the catalog does: ${composeFindingsText(review.findings)}`}. Restore the whole backup instead, which writes the compose file again from the catalog, or lists such settings and asks you to allow them.`);
        }
      }
      await placeWithoutFollowing(path.join(staged, relativePath), live, relativePath, path.join(staged, ".previous"));
    } catch (error) {
      failure = error;
    } finally {
      await rm(staged, { recursive: true, force: true }).catch(() => {});
    }
    // Started again as it was running, after the same port check a start has: the restored path may
    // be its compose file, and something may have taken a port while it was stopped. A start that
    // does not work fails the job, saying the path came back, as a backup does when its app will not.
    let notStarted = null;
    if (status.running) {
      const done = failure ? `${manifest.name} was not started again either.` : `${relativePath} was restored from ${backupName}, but ${manifest.name} was not started again.`;
      try {
        const project = (await readProjectFiles(id)).compose;
        if (project !== null) await assertPortsFree(manifest, project, { progress, refused: done });
        const start = await compose(id, ["start"], { timeout: 180_000, progress });
        if (!start.ok) notStarted = new Error(`${failure ? `${manifest.name} did not start again either` : `${relativePath} was restored from ${backupName}, but ${manifest.name} did not start again`}: ${redact(start.stderr).split("\n").filter(Boolean).slice(-2).join(" ") || "docker compose start failed"}`);
      } catch (error) {
        notStarted = error;
      }
      if (notStarted) progress?.(notStarted.message, "stderr");
    }
    if (failure) throw notStarted ? Object.assign(new Error(`${String(failure.message).replace(/[.\s]+$/, "")}. ${notStarted.message}`), { code: notStarted.code }) : failure;
    if (notStarted) throw notStarted;
    return { restored: true, id, backup: backupName, path: relativePath, type: member.type, sizeBytes: member.sizeBytes, checkpoint: saved, ...(warnings.length ? { warnings } : {}) };
  }

  async function deleteAppBackup({ id, backup: backupName }) {
    await ensureManifest(id);
    if (typeof backupName !== "string" || !backupNamePattern.test(backupName)) throw new Error("Backup name is invalid");
    const backupDirectory = backupDirFor(id);
    await stat(path.join(backupDirectory, backupName)).catch(() => { throw new Error(`Backup ${backupName} does not exist`); });
    await rm(path.join(backupDirectory, backupName), { force: true });
    await rm(path.join(backupDirectory, backupName.replace(/\.tar\.gz$/, ".json")), { force: true });
    return { deleted: true, id, backup: backupName };
  }

  return { interruptedBackups, resumeInterruptedBackup, backupMany, checkpoint, backup, countAppBackups, backupProtection, listAppBackups, verifyAppBackup, reviewAppBackup, reviewArchive, dataFoldersRefused, restoreAppBackup, listAppBackupFiles, restoreAppBackupPath, deleteAppBackup };
}
