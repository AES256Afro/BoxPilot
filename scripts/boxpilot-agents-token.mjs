#!/usr/bin/env node
/*
 * Hands the agents runner its key (M62), as boxpilot-agents.service's ExecStartPre (run as root).
 *
 * The web service writes the key into its own folder, /var/lib/boxpilot/agents/runner.token. This
 * was LoadCredential=, and systemd reads a credential as root and follows links: a web service taken
 * over could put a link there to /etc/shadow or the backup passwords, and systemd handed that file
 * to the runner, which sent it back to the web service as its key. Here the key is read as the web
 * service's own account, so a link leads only where that account could already read, and only a
 * regular file of at most 256 bytes in the key's shape is taken (a pipe, a device or /dev/zero is
 * refused before a byte is read). Root then writes it for the runner alone, 0400 in the runner's
 * runtime folder, which systemd removes when the runner stops.
 */
import { closeSync, constants as fsConstants, fstatSync, lchownSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { replaceFileWithoutFollowing } from "../server/durable-file.mjs";

const keyShape = /^[A-Za-z0-9_-]{20,200}$/;
const maxBytes = 256;
const readNoFollow = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

/** The key file's text: a regular file, never through a link at its name, never more than maxBytes. */
function readKey(file) {
  const descriptor = openSync(file, readNoFollow);
  try {
    const info = fstatSync(descriptor);
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    if (info.size > maxBytes) throw new Error(`${file} is larger than a runner key`);
    const buffer = Buffer.alloc(maxBytes + 1);
    const read = readSync(descriptor, buffer, 0, buffer.length, 0);
    if (read > maxBytes) throw new Error(`${file} is larger than a runner key`);
    const key = buffer.subarray(0, read).toString("utf8").trim();
    if (!keyShape.test(key)) throw new Error(`${file} does not hold a runner key`);
    return key;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Run `read` with the kernel checking every step as `uid`/`gid` would be checked, then become root
 * again. Synchronous on purpose: nothing else runs while the effective ids are the web service's.
 *
 * @template T
 * @param {number} uid
 * @param {number} gid
 * @param {() => T} read
 * @returns {T}
 */
function asAccount(uid, gid, read) {
  if (uid === 0 || process.geteuid?.() !== 0) return read();
  const groups = process.getgroups();
  const egid = process.getegid();
  process.setgroups([gid]);
  process.setegid(gid);
  process.seteuid(uid);
  try {
    return read();
  } finally {
    process.seteuid(0);
    process.setegid(egid);
    process.setgroups(groups);
  }
}

/**
 * @param {{
 *   source: string,
 *   stateDirectory: string,
 *   target: string,
 *   as?: <T>(uid: number, gid: number, read: () => T) => T,
 * }} options
 */
export async function handOverRunnerKey({ source, stateDirectory, target, as = asAccount }) {
  // Whose folder the key is in: only root can give /var/lib/boxpilot away, and it sits in /var/lib.
  const state = lstatSync(stateDirectory);
  if (!state.isDirectory()) throw new Error(`${stateDirectory} is not a folder`);
  const key = as(state.uid, state.gid, () => readKey(source));
  const folder = lstatSync(path.dirname(target));
  if (!folder.isDirectory()) throw new Error(`${path.dirname(target)} is not a folder`);
  await replaceFileWithoutFollowing(target, `${key}\n`, { mode: 0o400 });
  // The new file is root's: give it to the runner, whose folder this is, without following a link.
  lchownSync(target, folder.uid, folder.gid);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const source = process.env.BOXPILOT_AGENTS_TOKEN_SOURCE ?? "/var/lib/boxpilot/agents/runner.token";
  await handOverRunnerKey({
    source,
    stateDirectory: path.dirname(path.dirname(source)),
    target: path.join(process.env.RUNTIME_DIRECTORY ?? "/run/boxpilot-agents", "runner-token"),
  }).catch((error) => {
    console.error(`[boxpilot-agents] the runner's key was not handed over: ${error.message}`);
    process.exit(1);
  });
}
