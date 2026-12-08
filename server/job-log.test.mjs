import { chmod, mkdtemp, open, readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { onWindows } from "../test/platform.mjs";
import { createJobLogReader, createJobLogWriter, jobLogPath, maxJobLogBytes, maxJobLogLineBytes } from "./job-log.mjs";

const directories = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
const jobId = "11111111-2222-4333-8444-555555555555";

describe("job log", () => {
  // Linux only: POSIX file modes.
  it.skipIf(onWindows)("appends timestamped lines that a reader can tail incrementally, then removes the file", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-joblog-")); directories.push(directory);
    const writer = createJobLogWriter({ jobId, directory, now: () => new Date("2026-08-19T12:00:00.000Z") });
    await writer.append("hello", "stdout");
    await writer.append("oops", "stderr");
    expect(((await stat(writer.path)).mode & 0o777)).toBe(0o640);
    const reader = createJobLogReader({ directory });
    const first = await reader.read(jobId, 0);
    expect(first.text).toBe("2026-08-19T12:00:00.000Z   hello\n2026-08-19T12:00:00.000Z ! oops\n");
    await writer.append("more");
    const second = await reader.read(jobId, first.offset);
    expect(second.text).toBe("2026-08-19T12:00:00.000Z   more\n");
    await reader.remove(jobId);
    expect(await readdir(directory)).toEqual([]);
    expect((await reader.read(jobId, 0)).exists).toBe(false);
  });

  it("refuses non-UUID job ids and is a no-op without a job id", async () => {
    expect(() => jobLogPath("../etc/passwd", "/tmp")).toThrow("UUID");
    const writer = createJobLogWriter({ jobId: null });
    expect(writer.enabled).toBe(false);
    await expect(writer.append("x")).resolves.toBeUndefined();
  });
});

describe("following a job log", () => {
  it("returns only what is new, without re-reading the whole file", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-joblog-follow-"));
    directories.push(directory);
    const jobId = "11111111-1111-4111-8111-111111111111";
    const writer = createJobLogWriter({ jobId, directory });
    const reader = createJobLogReader({ directory });

    await writer.append("first line\n");
    const first = await reader.read(jobId, 0);
    expect(first.text).toContain("first line");
    expect(first.exists).toBe(true);

    // Nothing new: no bytes, and the offset does not move.
    const idle = await reader.read(jobId, first.offset);
    expect(idle).toMatchObject({ text: "", offset: first.offset, exists: true });

    await writer.append("second line\n");
    const next = await reader.read(jobId, first.offset);
    // Only the new bytes, not the file: the first line is not in this read.
    expect(next.text).toContain("second line");
    expect(next.text).not.toContain("first line");
    expect(next.offset).toBeGreaterThan(first.offset);

    // An offset past the end (a truncated or rotated file) is clamped rather than throwing.
    expect(await reader.read(jobId, next.offset + 10_000)).toMatchObject({ text: "" });
  });
});


describe("log files under the helper's umask", () => {
  // Linux only: POSIX file modes and umask.
  it.skipIf(onWindows)("are readable by the service group whatever umask the process runs with", async () => {
    // boxpilot-helper.service runs with UMask=0077. A mode passed to open() is only a request; the
    // umask edits it, and 0640 became 0600 - a log root wrote and the web service could not read.
    const previous = process.umask(0o077);
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-joblog-umask-"));
    try {
      const writer = createJobLogWriter({ jobId: "11111111-1111-4111-8111-111111111111", directory: path.join(directory, "logs"), gid: null });
      await writer.append("hello", "stdout");
      const file = (await stat(path.join(directory, "logs", "11111111-1111-4111-8111-111111111111.log"))).mode & 0o777;
      const dir = (await stat(path.join(directory, "logs"))).mode & 0o777;
      expect(file).toBe(0o640);
      expect(dir).toBe(0o750);
    } finally {
      process.umask(previous);
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("bounded log storage and reads", () => {
  it("bounds a single oversized Unicode line and a burst of concurrent writes", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-log-budget-")); directories.push(directory);
    const writer = createJobLogWriter({ jobId, directory });
    await writer.append("😀".repeat(100_000));
    const reader = createJobLogReader({ directory });
    const first = await reader.read(jobId);
    expect(Buffer.byteLength(first.text)).toBeLessThanOrEqual(maxJobLogLineBytes);
    expect(first.text).toContain("[output truncated]");
    expect(first.text).not.toContain("�");
    await Promise.all(Array.from({ length: 100 }, () => writer.append("x".repeat(100_000))));
    expect((await stat(writer.path)).size).toBeLessThanOrEqual(maxJobLogBytes);
  });
  it("caps allocations when an old or damaged log file is unexpectedly large", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-log-sparse-")); directories.push(directory);
    const handle = await open(jobLogPath(jobId, directory), "w");
    await handle.truncate(512 * 1024 ** 2); await handle.close();
    const result = await createJobLogReader({ directory }).read(jobId);
    expect(result.offset).toBe(maxJobLogBytes);
    expect(Buffer.byteLength(result.text)).toBe(maxJobLogBytes);
  });
  it("replaces the fixed canary probe so old capped evidence cannot masquerade as a fresh write", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-log-probe-")); directories.push(directory);
    const first = createJobLogWriter({ jobId, directory });
    await first.append("old probe");
    const next = createJobLogWriter({ jobId, directory, replaceExisting: true });
    expect(await next.append("fresh probe")).toBe(true);
    const result = await createJobLogReader({ directory }).read(jobId);
    expect(result.text).toContain("fresh probe");
    expect(result.text).not.toContain("old probe");
  });
});

it("flush waits for fire-and-forget output before the operation can publish a result", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-log-flush-")); directories.push(directory);
  const writer = createJobLogWriter({ jobId, directory });
  void writer.append("one"); void writer.append("two");
  await writer.flush();
  const report = await createJobLogReader({ directory }).read(jobId);
  expect(report.text).toContain("one"); expect(report.text).toContain("two");
});

describe("the order and the end of a long log", () => {
  it("keeps lines in the order they were appended, however many arrive at once", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-log-order-")); directories.push(directory);
    const writer = createJobLogWriter({ jobId, directory });
    // Varying sizes make independent appends finish in a different order than they started.
    for (let index = 0; index < 400; index += 1) void writer.append(`line ${index} ${"x".repeat((index * 7919) % 8_000)}`);
    await writer.flush();
    const { text } = await createJobLogReader({ directory }).read(jobId);
    const order = text.trim().split("\n").map((line) => Number(line.match(/ line (\d+) /)?.[1]));
    expect(order).toEqual(Array.from({ length: 400 }, (_, index) => index));
  });

  it("says where it was cut, and still ends with the last lines the operation wrote", async () => {
    // Everything after the cap used to vanish silently - including the error that ended the job.
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-log-tail-")); directories.push(directory);
    const writer = createJobLogWriter({ jobId, directory });
    const lines = Math.ceil((maxJobLogBytes * 2) / 60_000);
    for (let index = 0; index < lines; index += 1) void writer.append(`step ${index} ${"y".repeat(60_000)}`);
    void writer.append("final error: the disk is full", "stderr");
    await writer.flush();
    expect((await stat(writer.path)).size).toBeLessThanOrEqual(maxJobLogBytes);
    const { text } = await createJobLogReader({ directory }).read(jobId);
    expect(text.match(/log truncated at 4 MiB/g)).toHaveLength(1);
    expect(text.trimEnd().split("\n").at(-1)).toMatch(/! final error: the disk is full$/);
    expect(text).toContain(`step ${lines - 1} `);
    expect(text.indexOf("log truncated")).toBeLessThan(text.indexOf(`step ${lines - 1} `));
  });
});

describe("checking that a finished log can be opened (M30.1)", () => {
  // Root reads through any mode, so the refusal half needs an ordinary account, which CI is.
  const asRoot = process.getuid?.() === 0;

  it("opens and stats without reading, and says absent for a job that printed nothing", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-joblog-check-")); directories.push(directory);
    const reader = createJobLogReader({ directory });
    expect(await reader.check(jobId)).toEqual({ state: "absent", path: jobLogPath(jobId, directory) });
    const writer = createJobLogWriter({ jobId, directory, now: () => new Date("2026-09-28T12:00:00.000Z") });
    await writer.append("done", "stdout");
    expect(await reader.check(jobId)).toEqual({ state: "readable", bytes: Buffer.byteLength("2026-09-28T12:00:00.000Z   done\n"), path: jobLogPath(jobId, directory) });
    // A missing log folder is a job that never wrote, not a folder BoxPilot is kept out of.
    expect((await createJobLogReader({ directory: path.join(directory, "never-created") }).check(jobId)).state).toBe("absent");
  });

  // Linux only: POSIX file modes, as an unprivileged account.
  it.skipIf(onWindows || asRoot)("names the file or the folder whose mode kept this process out", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-joblog-check-")); directories.push(directory);
    const logs = path.join(directory, "logs");
    const writer = createJobLogWriter({ jobId, directory: logs });
    await writer.append("written by the helper", "stdout");
    const reader = createJobLogReader({ directory: logs });
    // A file this account has no read on, as the web service had none on a 0600 root file.
    await chmod(jobLogPath(jobId, logs), 0o000);
    expect(await reader.check(jobId)).toMatchObject({ state: "unreadable", code: "EACCES", blocking: { what: "file", mode: 0o000 } });
    await chmod(jobLogPath(jobId, logs), 0o640);
    // A folder it cannot search, as the umask made 0700: the file cannot even be looked for, which is not "absent".
    await chmod(logs, 0o000);
    try {
      expect(await reader.check(jobId)).toMatchObject({ state: "unreadable", code: "EACCES", blocking: { what: "folder", mode: 0o000 } });
      expect(await reader.check("22222222-2222-4222-8222-222222222222")).toMatchObject({ state: "unreadable" });
    } finally { await chmod(logs, 0o750); }
    expect((await reader.check(jobId)).state).toBe("readable");
  });
});

describe("what a job's output may not show (M62)", () => {
  const write = async (lines) => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-joblog-")); directories.push(directory);
    const writer = createJobLogWriter({ jobId, directory, now: () => new Date("2026-12-04T12:00:00.000Z") });
    for (const line of lines) await writer.append(line);
    await writer.flush();
    return (await createJobLogReader({ directory }).read(jobId, 0)).text.split("\n").filter(Boolean).map((line) => line.replace(/^\S+Z [ !] /, ""));
  };

  it("takes secrets out of root command lines and tool output", async () => {
    const token = `ghp_${"a1".repeat(18)}`;
    const text = (await write([
      "$ rclone sync /mnt/boxpilot/backup remote: --s3-secret-access-key wJalrXUtnFEMI-K7MDENG",
      "$ curl -H Authorization: Bearer abcdefghijklmnop https://ntfy.example/topic",
      `pushed with ${token}`,
      "RESTIC_PASSWORD=hunter2hunter2 restic snapshots",
      "{\"password\":\"p4ssw0rd!\",\"user\":\"owner\"}",
      "connecting to postgres://app:s3cretpw@db:5432/app",
      "Cookie: boxpilot_session=abc123; theme=dark",
      "a webhook https://hooks.example/run?token=t0p&mode=x",
    ])).join("\n");
    for (const secret of ["wJalrXUtnFEMI-K7MDENG", "abcdefghijklmnop", token, "hunter2hunter2", "p4ssw0rd!", "s3cretpw", "abc123", "t0p"]) expect(text, secret).not.toContain(secret);
    // What is not a secret stays to read.
    for (const kept of ["$ rclone sync /mnt/boxpilot/backup remote:", "restic snapshots", "\"user\":\"owner\"", "@db:5432/app"]) expect(text, kept).toContain(kept);
  });

  it("drops a private key printed a line at a time, and keeps what follows it", async () => {
    const body = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7", "Vh9kP2b3sNq1Zxw+Q8lR0f4a/9mJ0YtW5u6v7w8x9y0z1A2B3C4D", ""];
    const lines = await write(["writing the key:", "-----BEGIN PRIVATE KEY-----", ...body, "-----END PRIVATE KEY-----", "key written", "-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=", "Error: something else went wrong", "done"]);
    expect(lines).toEqual(["writing the key:", "[REDACTED_PRIVATE_KEY]", "key written", "[REDACTED_PRIVATE_KEY]", "Error: something else went wrong", "done"]);
    // In one piece, on one line, or after a PuTTY header.
    expect(await write([`-----BEGIN RSA PRIVATE KEY-----\n${body.join("\n")}\n-----END RSA PRIVATE KEY----- left`, "Private-Lines: 2", body[0], body[1], "Private-MAC: 0a1b", "after"])).toEqual(["[REDACTED_PRIVATE_KEY]", " left", "Private-Lines: 2", "Private-MAC: 0a1b", "after"]);
  });

  it("reads a huge line only as far as a line can go", async () => {
    const [line] = await write([`password=${"x".repeat(maxJobLogLineBytes * 4)}`]);
    expect(line).toBe("password=[REDACTED]");
  });
});
