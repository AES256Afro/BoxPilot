import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onWindows } from "../../test/platform.mjs";
import { parseSignerKey, signerFileText } from "../release-signer.mjs";
import { catalogPinsRead, pinsNamespace, pinsUrl } from "./catalog-pins.mjs";

const execute = promisify(execFile);
const now = () => new Date("2026-12-23T12:00:00.000Z");
const list = (more = {}) => JSON.stringify({ schema: 1, version: "1.271.0", commit: "c".repeat(40), publishedAt: "2026-12-23T09:30:00.000Z", apps: { wiki: { settings: "a".repeat(64), image: `ghcr.io/example/wiki:1.0.1@sha256:${"b".repeat(64)}`, version: "1.0.1", sidecars: {} } }, ...more });
const answer = (pins, signature = null) => vi.fn(async () => new Response(JSON.stringify({ pins, signature })));

describe("reading the published list of newer app versions", () => {
  let folder; let file; let signersFile;
  beforeEach(async () => { folder = await mkdtemp(path.join(os.tmpdir(), "boxpilot-pins-read-")); file = path.join(folder, "catalog-pins.json"); signersFile = path.join(folder, "release-signers"); });
  afterEach(() => rm(folder, { recursive: true, force: true }));
  const read = (fetchImpl, more = {}) => catalogPinsRead({}, { fetchImpl, now, file, signersFile, ...more });
  const kept = () => readFile(file, "utf8").then((text) => JSON.parse(JSON.parse(text).pins), () => null);

  it("asks one fixed address and keeps what it says, readable by the web service", async () => {
    const fetchImpl = answer(list());
    expect(await catalogPinsRead({ url: "https://elsewhere.example", file: "/etc/passwd" }, { fetchImpl, now, file, signersFile })).toEqual({ changed: true, publishedAt: "2026-12-23T09:30:00.000Z", version: "1.271.0", commit: "c".repeat(40), apps: 1 });
    expect(fetchImpl).toHaveBeenCalledWith(pinsUrl, expect.objectContaining({ redirect: "error" }));
    expect(await kept()).toMatchObject({ apps: { wiki: { version: "1.0.1" } } });
    if (!onWindows) expect((await stat(file)).mode & 0o777).toBe(0o644);
    // The same list again changes nothing on disk, so the catalog is not read again for it.
    const before = (await stat(file)).mtimeMs;
    expect(await read(answer(list()))).toMatchObject({ changed: false });
    expect((await stat(file)).mtimeMs).toBe(before);
  });

  it("keeps the list it has when the source fails", async () => {
    await read(answer(list()));
    const failures = [
      [async () => new Response("", { status: 404 }), "GitHub has no list yet"], [async () => new Response("", { status: 503 }), "GitHub answered 503"],
      [async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }, "ENOTFOUND"],
      [async () => { throw new DOMException("timed out", "TimeoutError"); }, "did not answer in 30 seconds"],
      [async () => new Response("<html>"), "not JSON"], [answer(list({ apps: { wiki: { image: "x" } } })), "wiki"],
    ];
    for (const [fetchImpl, words] of failures) await expect(read(fetchImpl)).rejects.toThrow(words);
    expect(await kept()).toMatchObject({ publishedAt: "2026-12-23T09:30:00.000Z" });
  });

  it("refuses an older list than it has, and one from the future", async () => {
    await read(answer(list()));
    await expect(read(answer(list({ publishedAt: "2026-12-20T09:30:00.000Z" })))).rejects.toThrow("older than the one this server has (2026-12-23)");
    await expect(read(answer(list({ publishedAt: "2027-06-01T00:00:00.000Z" })))).rejects.toThrow("still to come");
    expect(await kept()).toMatchObject({ publishedAt: "2026-12-23T09:30:00.000Z" });
    // One it cannot read any more does not keep a good one out.
    await writeFile(file, "{ broken");
    expect(await read(answer(list()))).toMatchObject({ changed: true });
  });

  // Needs ssh-keygen where Ubuntu and macOS have it.
  it.skipIf(onWindows)("takes only what the release key signed, for this and nothing else, once one is set", async () => {
    const key = path.join(folder, "key"); const other = path.join(folder, "other");
    for (const name of [key, other]) await execute("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", name]);
    await writeFile(signersFile, signerFileText(parseSignerKey(await readFile(`${key}.pub`, "utf8"))));
    const signed = async (text, by, namespace = pinsNamespace) => {
      const target = path.join(folder, "text");
      await writeFile(target, text); await rm(`${target}.sig`, { force: true });
      await execute("/usr/bin/ssh-keygen", ["-Y", "sign", "-q", "-f", by, "-n", namespace, target]);
      return readFile(`${target}.sig`, "utf8");
    };
    await expect(read(answer(list()))).rejects.toThrow("carries no signature");
    await expect(read(answer(list(), await signed(list(), other)))).rejects.toThrow("not signed by the release key");
    await expect(read(answer(list(), await signed(list(), key, "boxpilot-release")))).rejects.toThrow("not signed by the release key");
    await expect(read(answer(list({ version: "1.272.0" }), await signed(list(), key)))).rejects.toThrow("not signed by the release key");
    expect(await kept()).toBeNull();
    expect(await read(answer(list(), await signed(list(), key)))).toMatchObject({ changed: true });
    // A key file that is there and says nothing readable is not "no key".
    await writeFile(signersFile, "boxpilot-release nonsense\n");
    await expect(read(answer(list({ publishedAt: "2026-12-23T10:30:00.000Z" })))).rejects.toThrow("could not be read");
  });
});
