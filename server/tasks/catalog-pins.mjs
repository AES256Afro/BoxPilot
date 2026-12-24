/**
 * Root-side read of the published list of newer app images (ADR-023). The web service only says
 * when: the address is fixed here, and what comes back is checked here, because the helper deploys
 * what this file names and nothing the web service hands over may decide that.
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { readBounded } from "../../packages/harness/src/index.mjs";
import { defaultPinsFile, maxPinsBytes, openPins, readPins } from "../catalog/pins.mjs";
import { replaceFileWithoutFollowing } from "../durable-file.mjs";
import { fixedRun } from "../exec.mjs";
import { releaseSignersPath, signersLine } from "../release-signer.mjs";
import { releaseRepository } from "./update.mjs";

/** The branch and file the catalog-pins workflow writes. */
export const pinsUrl = `https://raw.githubusercontent.com/${releaseRepository}/catalog-pins/catalog-pins.json`;
/** Its own namespace: a signature over a release's archive or tag is not one over this list. */
export const pinsNamespace = "boxpilot-catalog";
const aheadMs = 24 * 60 * 60_000;

async function checkSignature({ text, signature }, line, run) {
  if (!signature) throw new Error("the list carries no signature, and this server takes only what your release key signed");
  const work = await mkdtemp(path.join(os.tmpdir(), "boxpilot-pins-"));
  try {
    const signers = path.join(work, "signers"); const file = path.join(work, "list.sig");
    await replaceFileWithoutFollowing(signers, line);
    await replaceFileWithoutFollowing(file, signature);
    const checked = await run("/usr/bin/ssh-keygen", ["-Y", "verify", "-f", signers, "-I", "boxpilot-release", "-n", pinsNamespace, "-s", file], { input: text, timeout: 20_000 });
    if (!checked.ok) throw new Error("the list is not signed by the release key set on this server");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * @param {object} [_parameters]
 * @param {{ fetchImpl?: typeof fetch, run?: typeof fixedRun, now?: () => Date, file?: string, signersFile?: string, log?: ((line: string, stream?: string) => void) | null }} [context]
 */
export async function catalogPinsRead(_parameters = {}, { fetchImpl = globalThis.fetch, run = fixedRun, now = () => new Date(), file = defaultPinsFile, signersFile = releaseSignersPath, log = null } = {}) {
  let text;
  try {
    const response = await fetchImpl(pinsUrl, { redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "BoxPilot", "cache-control": "no-cache" } });
    if (response.status === 404) throw new Error("GitHub has no list yet");
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    text = await readBounded(response, maxPinsBytes);
  } catch (error) {
    throw new Error(error?.name === "TimeoutError" ? "GitHub did not answer in 30 seconds" : String(error?.cause?.code ?? error?.message ?? error));
  }
  const opened = openPins(text);
  const line = await signersLine({ file: signersFile, namespace: pinsNamespace });
  if (line) await checkSignature(opened, line, run);
  const { list } = opened;
  // A list from the future would make every later one look old.
  if (Date.parse(list.publishedAt) - now().getTime() > aheadMs) throw new Error(`the list is dated ${list.publishedAt.slice(0, 10)}, which is still to come`);
  // One this server cannot read any more is replaced; an older one than it has never goes in.
  const kept = await readPins(file).catch(() => null);
  if (kept && Date.parse(kept.publishedAt) > Date.parse(list.publishedAt)) throw new Error(`the list is older than the one this server has (${kept.publishedAt.slice(0, 10)})`);
  const changed = JSON.stringify(kept) !== JSON.stringify(list);
  if (changed) await replaceFileWithoutFollowing(file, JSON.stringify({ pins: opened.text, signature: opened.signature }), { mode: 0o644 });
  const apps = Object.keys(list.apps).length;
  log?.(`${changed ? "Took" : "Already has"} the list of ${list.publishedAt} with ${apps} apps`);
  return { changed, publishedAt: list.publishedAt, version: list.version, commit: list.commit, apps };
}
