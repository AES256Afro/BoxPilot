/**
 * A release's prebuilt tree (M62), checked by the upgrade script's own program before a server uses
 * it in place of a build. Every case here is a tree someone could put on a release: a wrong one must
 * leave the staging folder empty, so the script builds from source instead.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { onWindows } from "../test/platform.mjs";
import { parseSignerKey, signerFileText } from "../server/release-signer.mjs";

const script = (await readFile("scripts/boxpilot-upgrade.sh", "utf8")).replaceAll("\r\n", "\n");
const program = /\nVERIFY_PREBUILT_SH='\n([\s\S]*?)\n'\n/.exec(script)?.[1];
const haveTools = ["tar", "ssh-keygen"].every((tool) => spawnSync("sh", ["-c", `command -v ${tool}`]).status === 0);
const commit = "a".repeat(40);

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))); });

/** One ustar header: written by hand, so a test can put in an archive what tar itself would not. */
function header(name, { type, size, link = "" }) {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, "utf8");
  block.write(`${(type === "5" ? 0o755 : 0o644).toString(8).padStart(7, "0")}\0`, 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(link, 157, 100, "utf8");
  block.write("ustar\0", 257);
  block.write("00", 263);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
}

function archive(entries) {
  const parts = [];
  for (const { name, content = "", type = name.endsWith("/") ? "5" : "0", link } of entries) {
    const body = type === "0" ? Buffer.from(content) : Buffer.alloc(0);
    parts.push(header(name, { type, size: body.length, link }));
    if (body.length) parts.push(body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

const release = (version = "1.2.3", built = commit) => [
  { name: "./" },
  { name: "./package.json", content: `{ "version": "${version}" }\n` },
  { name: "./release.json", content: `{"version":"${version}","commit":"${built}"}\n` },
  { name: "./server/" },
  { name: "./server/index.mjs", content: "export {};\n" },
];

const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${result.stderr}`);
};

async function fixture(entries = release(), { checksum = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "boxpilot-prebuilt-"));
  directories.push(root);
  const asset = path.join(root, "boxpilot-1.2.3.tar.gz");
  const bytes = archive(entries);
  await writeFile(asset, bytes);
  if (checksum) await writeFile(`${asset}.sha256`, `${createHash("sha256").update(bytes).digest("hex")}  boxpilot-1.2.3.tar.gz\n`);
  const key = (name) => { run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", `${name}@example.com`, "-f", path.join(root, name)]); return path.join(root, name); };
  const sign = (keyFile, namespace = "boxpilot-release") => run("ssh-keygen", ["-Y", "sign", "-q", "-f", keyFile, "-n", namespace, asset]);
  return { root, asset, key, sign };
}

async function check({ root, asset }, { version = "1.2.3", expect = commit, signers = "" } = {}) {
  const out = await mkdtemp(path.join(root, "out-"));
  const result = spawnSync("sh", ["-c", program, "verify-prebuilt", asset, version, expect, signers, out], { encoding: "utf8" });
  return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim(), files: (await readdir(out)).sort() };
}

const signersFor = async (root, publicKeyFile) => {
  const file = path.join(root, "release-signers");
  await writeFile(file, signerFileText(parseSignerKey(await readFile(publicKeyFile, "utf8"))));
  return file;
};

describe("checking a release's prebuilt tree before using it", () => {
  it("is in the script as one program, with no single quote inside", () => {
    expect(program).toBeTruthy();
    expect(program).not.toContain("'");
  });

  // Real tar, gzip and ssh-keygen over real files: needs a POSIX shell and filesystem.
  describe.skipIf(onWindows || !haveTools)("against archives on disk", () => {
    it("unpacks a tree that matches its checksum, version and commit", async () => {
      const result = await check(await fixture());
      expect(result).toMatchObject({ status: 0, stdout: "1.2.3", files: ["package.json", "release.json", "server"] });
    });

    it("takes any commit when none was reviewed (a tag named by hand), but not another version", async () => {
      const built = await fixture(release("1.2.3", "b".repeat(40)));
      expect(await check(built, { expect: "" })).toMatchObject({ status: 0 });
      expect(await check(built)).toMatchObject({ status: 3, files: [] });
      expect((await check(built)).stderr).toContain(`was built from another commit than ${commit}`);
      const older = await fixture(release("1.2.2"));
      expect(await check(older, { expect: "" })).toMatchObject({ status: 3, stderr: "boxpilot-1.2.3.tar.gz is not BoxPilot 1.2.3", files: [] });
    });

    it("refuses a tree with no checksum, a changed byte, or one that is not an archive", async () => {
      expect(await check(await fixture(release(), { checksum: false }))).toMatchObject({ status: 3, files: [] });
      const changed = await fixture();
      const bytes = await readFile(changed.asset);
      bytes[bytes.length - 9] ^= 1;
      await writeFile(changed.asset, bytes);
      expect(await check(changed)).toMatchObject({ status: 3, stderr: "boxpilot-1.2.3.tar.gz does not match its checksum", files: [] });
      const text = await fixture();
      await writeFile(text.asset, "not an archive\n");
      await writeFile(`${text.asset}.sha256`, `${createHash("sha256").update("not an archive\n").digest("hex")}  x\n`);
      expect(await check(text)).toMatchObject({ status: 3, files: [] });
    });

    it("refuses links, devices and paths that climb out, which a build never makes", async () => {
      for (const extra of [
        { name: "./server/shadow", type: "2", link: "/etc/shadow" },
        { name: "./server/hard", type: "1", link: "./package.json" },
        { name: "./server/pipe", type: "6" },
        { name: "./../escape.mjs", content: "x" },
        { name: "./server/../../escape.mjs", content: "x" },
      ]) {
        const result = await check(await fixture([...release(), extra]));
        expect(result.status, `${extra.name}: ${result.stderr}`).toBe(3);
        expect(result.files, extra.name).toEqual([]);
      }
    });

    it("on a server with a release key, takes only that key's signature in the release namespace", async () => {
      const built = await fixture();
      const owner = built.key("release");
      const stranger = built.key("stranger");
      const signers = await signersFor(built.root, `${owner}.pub`);
      expect(await check(built, { signers })).toMatchObject({ status: 3, files: [] });
      expect((await check(built, { signers })).stderr).toContain("carries no signature");
      built.sign(stranger);
      expect((await check(built, { signers })).stderr).toContain("is not signed by the release key");
      await rm(`${built.asset}.sig`);
      // A signature made for git (a tag's) is not a signature of a release tree.
      built.sign(owner, "git");
      expect(await check(built, { signers })).toMatchObject({ status: 3, files: [] });
      await rm(`${built.asset}.sig`);
      built.sign(owner);
      expect(await check(built, { signers })).toMatchObject({ status: 0, files: ["package.json", "release.json", "server"] });
    });
  });
});

describe("where the prebuilt tree sits in the upgrade", () => {
  const at = (text) => {
    const index = script.indexOf(text);
    expect(index, text).toBeGreaterThan(0);
    return index;
  };

  it("is tried after the lock and the release key's file are checked, and before any build", () => {
    const tried = at('if sh -c "$VERIFY_PREBUILT_SH" verify-prebuilt');
    expect(tried).toBeGreaterThan(at("if ! flock -n 9; then"));
    expect(tried).toBeGreaterThan(at('fail "${SIGNERS} must be owned by root and writable by nobody else. Nothing was changed."'));
    expect(tried).toBeLessThan(at('log "checking that ${TAG} is signed by the release key in ${SIGNERS}"'));
    expect(tried).toBeLessThan(at("npm run build --silent"));
  });

  it("starts the staging folder afresh and builds from source when the tree is refused", () => {
    const refused = script.slice(at('log "not using a prebuilt tree'), at('rm -rf "$FETCHED" "${STAGING}.verify"'));
    expect(refused).toContain('rm -rf "$STAGING"; mkdir -p "$STAGING"');
    expect(script).toMatch(/if \[ "\$PREBUILT" -eq 0 \]; then\n {2}log "building BoxPilot/);
  });

  it("can be turned off, and its download is removed with the staging tree when a run stops", () => {
    expect(script).toContain('[ "${BOXPILOT_PREBUILT:-1}" != 0 ]');
    expect(script).toMatch(/cleanup_staging\(\) \{[^\n]*\$\{STAGING\}\.prebuilt/);
  });
});
