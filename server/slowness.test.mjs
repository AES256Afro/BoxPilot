import { describe, expect, it } from "vitest";
import { containerIdOf, explainSlowness, inspectSlowness, parseContainerNames, parsePidStat } from "./slowness.mjs";
import { performanceOperations } from "./ops/performance.mjs";

/*
 * "Why is it slow right now" (M60), over a /proc that changes between the two readings: the busiest
 * process is the one busy in that second, its container named, and the words say which resource is
 * the hold-up.
 */

const containerId = "a".repeat(64);
const pidStat = (pid, name, ticks, rssPages = 25_600) => `${pid} (${name}) S 1 1 1 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 100 1000 ${rssPages}`;
const pidIo = (read, write) => `rchar: 0\nwchar: 0\nsyscr: 0\nsyscw: 0\nread_bytes: ${read}\nwrite_bytes: ${write}\ncancelled_write_bytes: 0`;
const pressure = (some, full) => `some avg10=${some.toFixed(2)} avg60=1.00 avg300=1.00 total=10\nfull avg10=${full.toFixed(2)} avg60=1.00 avg300=1.00 total=5`;
const MiB = 1_048_576;

/** Two readings of a fake /proc: `before` until the wait, `after` from then on. */
function fakeProc(before, after) {
  let phase = before;
  let clock = 0;
  return {
    readProc: async (name) => { if (!(name in phase)) throw new Error(`ENOENT ${name}`); return phase[name]; },
    listPids: async () => Object.keys(phase).filter((key) => /^\d+\/stat$/.test(key)).map((key) => key.split("/")[0]),
    wait: async () => { phase = after; clock += 1000; },
    elapsed: () => clock,
    now: () => new Date("2026-12-03T22:00:00.000Z"),
    containerNames: async () => new Map([[containerId, "immich-db"]]),
  };
}

const base = { meminfo: "MemTotal:       16000000 kB\nMemAvailable:    8000000 kB", vmstat: "pswpin 100\npswpout 50", "pressure/cpu": pressure(2, 0), "pressure/memory": pressure(0, 0), "pressure/io": pressure(1, 0) };

describe("why the server is slow right now", () => {
  it("names the disks when the processors wait on them, and the process in its container doing it", async () => {
    const before = { ...base, stat: "cpu  1000 0 500 8000 500 0 0 0", "200/stat": pidStat(200, "postgres", 50), "200/io": pidIo(0, 0), "200/cgroup": `0::/system.slice/docker-${containerId}.scope`, "300/stat": pidStat(300, "sshd", 10), "300/io": pidIo(0, 0) };
    const after = { ...before, stat: "cpu  1040 0 520 8140 700 0 0 0", "pressure/io": pressure(30, 22), "200/stat": pidStat(200, "postgres", 70), "200/io": pidIo(2 * MiB, 30 * MiB), "300/stat": pidStat(300, "sshd", 10) };
    const reading = await inspectSlowness(fakeProc(before, after));
    expect(reading).toMatchObject({ available: true, seconds: 1, cpu: { busyPercent: 15, iowaitPercent: 50 } });
    expect(reading.busiest).toEqual([expect.objectContaining({ pid: 200, name: "postgres", cpuPercent: 20, container: "immich-db", memoryBytes: 100 * MiB })]);
    expect(reading.disk).toEqual([expect.objectContaining({ pid: 200, readBytesPerSecond: 2 * MiB, writeBytesPerSecond: 30 * MiB })]);
    expect(reading.explanation.verdict).toBe("slow");
    expect(reading.explanation.lines[0]).toMatchObject({ resource: "disk", status: "danger" });
    expect(reading.explanation.lines[0].words).toBe("The disks are the hold-up: the processors waited on them 50% of the second, and everything waited 22% of the last ten seconds. The heaviest user is postgres (in immich-db), reading 2 MB and writing 30 MB a second.");
  });

  it("names the processors and the process busy in that second, not the one with the most time since it started", async () => {
    const before = { ...base, stat: "cpu  1000 0 500 8000 0 0 0 0", "10/stat": pidStat(10, "old-daemon", 900_000), "11/stat": pidStat(11, "ffmpeg", 100) };
    const after = { ...before, stat: "cpu  1380 0 500 8020 0 0 0 0", "pressure/cpu": pressure(55, 0), "10/stat": pidStat(10, "old-daemon", 900_001), "11/stat": pidStat(11, "ffmpeg", 280) };
    const reading = await inspectSlowness({ ...fakeProc(before, after), containerNames: async () => { throw new Error("docker is not answering"); } });
    expect(reading.busiest.map((process) => [process.name, process.cpuPercent, process.container])).toEqual([["ffmpeg", 180, null], ["old-daemon", 1, null]]);
    expect(reading.explanation.lines[0].words).toMatch(/^The processors are the hold-up: 95% in use, and work waited for them 55% of the last ten seconds\. The busiest is ffmpeg, at 180% of one thread\.$/);
  });

  it("says nothing is holding it up when nothing is, and says it cannot tell without /proc", async () => {
    const quiet = { ...base, stat: "cpu  1000 0 500 8000 0 0 0 0" };
    const reading = await inspectSlowness(fakeProc(quiet, { ...quiet, stat: "cpu  1010 0 505 8385 0 0 0 0" }));
    expect(reading.explanation).toMatchObject({ verdict: "clear", lines: [{ resource: "none", status: "good" }] });
    expect(reading.explanation.lines[0].words).toMatch(/^Nothing on this server is holding work up right now: the processors are 3\.8% in use, 7812\.5 MB of memory is free/);
    const none = await inspectSlowness({ readProc: async () => { throw new Error("ENOENT"); }, now: () => new Date("2026-12-03T22:00:00.000Z") });
    expect(none).toMatchObject({ available: false, explanation: { verdict: "unknown" } });
  });

  it("names memory when the server swaps with little left free", () => {
    const explained = explainSlowness({ cpu: { busyPercent: 20, iowaitPercent: 2 }, memory: { totalBytes: 16_000 * MiB, availableBytes: 600 * MiB, swapPagesPerSecond: 340 }, pressure: { memory: { full: { avg10: 3 } } }, busiest: [{ name: "java", cpuPercent: 30, memoryBytes: 9_000 * MiB, container: "paperless" }], disk: [] });
    expect(explained.verdict).toBe("slow");
    expect(explained.lines[0].words).toBe("Memory is short and holding work up: 600 MB free, swapping 340 pages a second, everything waited for it 3% of the last ten seconds. Of the busy processes, java (in paperless) holds the most, 9000 MB.");
  });

  it("reads a hostile process name as plain, bounded text", async () => {
    const hostile = `x) (y\u001b[31m<img src=x onerror=alert(1)>${"z".repeat(100)}`;
    expect(parsePidStat(pidStat(5, hostile, 3))).toMatchObject({ name: hostile, ticks: 3 });
    expect(parsePidStat("5 no-parens S")).toBeNull();
    const before = { ...base, stat: "cpu  1000 0 500 8000 0 0 0 0", "5/stat": pidStat(5, hostile, 0) };
    const reading = await inspectSlowness(fakeProc(before, { ...before, stat: "cpu  1100 0 500 8300 0 0 0 0", "5/stat": pidStat(5, hostile, 50) }));
    expect(reading.busiest[0].name).not.toMatch(/[\u0000-\u001f]/);
    expect(reading.busiest[0].name.length).toBeLessThanOrEqual(40);
    // A process that ended between the readings, or a pid taken by another, is left out.
    const gone = { ...base, stat: "cpu  1000 0 500 8000 0 0 0 0", "7/stat": pidStat(7, "first", 0) };
    expect((await inspectSlowness(fakeProc(gone, { ...gone, "7/stat": pidStat(7, "second", 90) }))).busiest).toEqual([]);
  });

  it("finds a container's id under either cgroup driver, and reads docker's list bounded", () => {
    expect(containerIdOf(`0::/system.slice/docker-${containerId}.scope`)).toBe(containerId);
    expect(containerIdOf(`12:memory:/docker/${containerId}`)).toBe(containerId);
    expect(containerIdOf("0::/user.slice/user-1000.slice")).toBeNull();
    expect(parseContainerNames(`${containerId} immich-db\nnot an id line\n${"b".repeat(64)} jellyfin`)).toEqual(new Map([[containerId, "immich-db"], ["b".repeat(64), "jellyfin"]]));
  });

  it("is a read for operators: it lists every process on the server (ADR-003)", () => {
    const operation = performanceOperations().find((candidate) => candidate.id === "system.slowness.inspect");
    expect(operation).toMatchObject({ readOnly: true, risk: "low", minimumRole: "operator" });
  });
});
