import { defineOperation } from "./registry.mjs";
import { releaseTagPattern } from "../tasks/update.mjs";
import { compareVersions } from "../release-updates.mjs";
import { parseSignerKey, readReleaseSigner, setReleaseSigner } from "../release-signer.mjs";

/**
 * An update staged for a version this server already runs, or an older one, has nothing to do: two
 * staged for 1.116 sat waiting for approval while the server ran 1.138, and approving one would
 * have put the old code back (M36).
 */
export function updateSuperseded(parameters, { version }) {
  const tag = typeof parameters?.tag === "string" ? parameters.tag : null;
  if (!tag || !version || compareVersions(tag.slice(1), version) > 0) return null;
  return `BoxPilot is already at ${version}, so the update to ${tag} has nothing to do`;
}

const systemctl = process.env.BOXPILOT_SYSTEMCTL_BINARY ?? "/usr/bin/systemctl";
const journalctl = process.env.BOXPILOT_JOURNALCTL_BINARY ?? "/usr/bin/journalctl";

/** `systemctl list-units --plain --no-legend` rows for boxpilot-update-* units. */
export function parseUpdateUnits(stdout) {
  return String(stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
    const [unit, load, active, sub, ...description] = line.split(/\s+/);
    return { unit, load, active, sub, description: description.join(" ") };
  }).filter((entry) => /^boxpilot-update-[0-9TZ]+\.service$/.test(entry.unit));
}

/** What the last update did, from its unit state and the upgrade script's own markers. */
export function updateOutcome(units, lines) {
  if (units.some((unit) => unit.active === "active" || unit.active === "activating")) return "running";
  const markers = lines.filter((line) => line.includes("[boxpilot-upgrade]"));
  const last = markers.at(-1) ?? "";
  if (/ is live;/.test(last)) return "live";
  if (/ERROR:/.test(last) || units.some((unit) => unit.active === "failed")) return "failed";
  return markers.length ? "running" : null;
}

/**
 * What runs on the server outside BoxPilot's jobs, in words, or null when nothing does: a root task
 * (it outlives the helper that started it), BoxPilot's own upgrade or restart, and Ubuntu's nightly
 * updates. A question systemd could not answer is not "nothing".
 */
async function workOutsideJobs({ run, selfRestart = null }) {
  const { waiting = false, restarting = false } = selfRestart?.status?.() ?? {};
  if (waiting || restarting) return "BoxPilot is about to restart";
  const listed = await run(systemctl, ["list-units", "--plain", "--no-legend", "--no-pager", "--state=active,activating,deactivating", "boxpilot-run@*", "boxpilot-update-*", "boxpilot-restart-*", "apt-daily-upgrade.service"], { timeout: 15_000 });
  if (!listed.ok) return "What else runs on the server could not be read";
  const units = listed.stdout.split("\n").map((line) => line.trim().split(/\s+/)[0]).filter(Boolean);
  if (units.some((unit) => unit.startsWith("boxpilot-update-"))) return "BoxPilot is being upgraded";
  if (units.some((unit) => unit.startsWith("boxpilot-restart-"))) return "BoxPilot is restarting";
  if (units.includes("apt-daily-upgrade.service")) return "Ubuntu is installing its own updates";
  return units.length ? "A BoxPilot task is still running" : null;
}

/** BoxPilot self-update (M4.5): the status read and the high-risk update itself. */
export function updateOperations() {
  return [
    defineOperation({
      // operator (ADR-003): it says what root is running.
      id: "system.busy.inspect", title: "See whether anything runs that an update should wait for", risk: "low", readOnly: true, internal: true, minimumRole: "operator", timeoutMs: 30_000,
      run: async (_parameters, { run, selfRestart }) => ({ busy: await workOutsideJobs({ run, selfRestart }) }),
    }),
    defineOperation({
      // operator (ADR-003): returns up to eighty raw journal lines as root; every other journal read needs an operator.
      id: "system.update.status", title: "Read BoxPilot update status", risk: "low", readOnly: true, minimumRole: "operator", timeoutMs: 30_000,
      description: "The most recent self-update units, the upgrade log they wrote, and the key releases must be signed with, if one is set.",
      run: async (_parameters, { run }) => {
        const [units, journal] = await Promise.all([
          run(systemctl, ["list-units", "--all", "--plain", "--no-legend", "--no-pager", "boxpilot-update-*"], { timeout: 15_000 }),
          run(journalctl, ["--no-pager", "-o", "short-iso", "-n", "80", "-u", "boxpilot-update-*"], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }),
        ]);
        const unitList = parseUpdateUnits(units.ok ? units.stdout : "");
        const lines = journal.ok ? journal.stdout.split("\n").filter((line) => line && !line.startsWith("-- ")) : [];
        return { units: unitList, log: lines, outcome: updateOutcome(unitList, lines), signer: await readReleaseSigner() };
      },
    }),
    defineOperation({
      id: "system.update", title: "Update BoxPilot", risk: "high", timeoutMs: 10 * 60_000, restartsService: true,
      description: "Downloads the chosen GitHub release and builds it, then copies the database (and stops, changing nothing, if the copy cannot be made), swaps the new version into place and restarts BoxPilot. If the new version does not pass its health check the previous tree is restored automatically, and the update log names the database copy that matches it. Let running jobs finish first; the restart interrupts them.",
      parameters: { fields: { tag: { type: "string", pattern: releaseTagPattern }, expectedCommit: { type: "string", pattern: /^[a-f0-9]{40}$/ } } },
      supersededWhen: updateSuperseded,
      run: (parameters, { runUnit, jobLog }) => runUnit.runTask("system.update", { tag: parameters.tag, expectedCommit: parameters.expectedCommit }, { timeoutMs: 5 * 60_000, logPath: jobLog?.path ?? null }),
    }),
    defineOperation({
      // High and owner only: the key decides which code this server will build and run as root.
      id: "system.update.signer.set", title: "Require signed BoxPilot releases", risk: "high", minimumRole: "owner", timeoutMs: 30_000,
      confirm: (parameters) => (parameters.publicKey ? "require signed releases" : "stop checking signatures"),
      description: "Sets the SSH public key a release tag must be signed with before an update builds it (git verify-tag), or clears it. With a key set, an update of a tag nobody signed with it stops before anything changes. Sign a release with: git tag -s vX.Y.Z (with git config gpg.format ssh).",
      parameters: { fields: { publicKey: { type: "string", optional: true, maxLength: 2400, validate: (value) => (parseSignerKey(value) ? null : "must be one SSH public key line, as ssh-keygen prints it") } } },
      run: (parameters) => setReleaseSigner({ publicKey: parameters.publicKey ?? null }),
    }),
  ];
}
