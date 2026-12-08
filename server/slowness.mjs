/**
 * Why the server is slow right now (M60): two readings of the kernel's figures a second apart, and
 * what they say in words. The processors, memory and the disks each have a pressure figure (the
 * share of time something waited for them) and a measure of their own; the processes are compared
 * between the readings, so the busiest is the one busy in that second, not the one with the most
 * time since it started. Runs in the helper, which can read every process's I/O counters.
 */
import { readdir, readFile } from "node:fs/promises";
import { parsePressure } from "./runtime-diagnostics.mjs";

/** `/proc/<pid>/stat`: the name sits in parentheses and may hold spaces or parentheses itself. */
export function parsePidStat(text) {
  const value = String(text ?? "");
  const open = value.indexOf("(");
  const close = value.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  // After the name: state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime ... rss is the 22nd field after it.
  const fields = value.slice(close + 2).trim().split(/\s+/);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const rssPages = Number(fields[21]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
  return { name: value.slice(open + 1, close), ticks: utime + stime, rssPages: Number.isFinite(rssPages) ? rssPages : 0 };
}

/** `/proc/<pid>/io`: bytes the process made the disks read and write. */
function parsePidIo(text) {
  const read = /^read_bytes:\s+(\d+)$/m.exec(String(text ?? ""));
  const write = /^write_bytes:\s+(\d+)$/m.exec(String(text ?? ""));
  return read && write ? { readBytes: Number(read[1]), writeBytes: Number(write[1]) } : null;
}

/** The whole machine's line of `/proc/stat`, as ticks busy, idle and waiting for the disks. */
function parseCpuLine(text) {
  const match = /^cpu\s+(.*)$/m.exec(String(text ?? ""));
  if (!match) return null;
  const [user = 0, nice = 0, system = 0, idle = 0, iowait = 0, irq = 0, softirq = 0, steal = 0] = match[1].trim().split(/\s+/).map(Number);
  return { total: user + nice + system + idle + iowait + irq + softirq + steal, idle, iowait };
}

/** Pages swapped in and out since boot, from `/proc/vmstat`. */
function parseSwapPages(text) {
  const swapIn = /^pswpin\s+(\d+)$/m.exec(String(text ?? ""));
  const swapOut = /^pswpout\s+(\d+)$/m.exec(String(text ?? ""));
  return swapIn && swapOut ? Number(swapIn[1]) + Number(swapOut[1]) : null;
}

/** A Docker container's full id from the process's cgroup line, under either cgroup driver. */
export function containerIdOf(cgroupText) {
  return /(?:docker[-/])([0-9a-f]{64})(?:\.scope)?/.exec(String(cgroupText ?? ""))?.[1] ?? null;
}

const plain = (value, max = 40) => String(value ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
const round1 = (value) => Math.round(value * 10) / 10;
const avg10 = (pressure, kind) => (Number.isFinite(pressure?.[kind]?.avg10) ? pressure[kind].avg10 : null);
const megabytes = (bytes) => `${round1(bytes / 1_048_576)} MB`;
const whose = (process) => (process.container ? `${process.name} (in ${process.container})` : process.name);

/**
 * What the readings say, worst first. Each line names a resource, how it stands, and in words what
 * is using it; `verdict` is "slow" when something is holding work up, "busy" when one is near it.
 * @param {any} reading as inspectSlowness returns it
 */
export function explainSlowness(reading) {
  const lines = [];
  const cpuWait = avg10(reading.pressure?.cpu, "some");
  const memoryWait = avg10(reading.pressure?.memory, "full");
  const ioWait = avg10(reading.pressure?.io, "full");
  const busiest = reading.busiest?.[0];
  const disk = reading.disk?.[0];
  const availablePercent = reading.memory?.totalBytes ? (reading.memory.availableBytes / reading.memory.totalBytes) * 100 : null;

  const cpuSlow = (cpuWait ?? 0) >= 40 || (reading.cpu?.busyPercent ?? 0) >= 90;
  const cpuBusy = (cpuWait ?? 0) >= 10 || (reading.cpu?.busyPercent ?? 0) >= 70;
  if (cpuSlow || cpuBusy) {
    lines.push({ resource: "cpu", status: cpuSlow ? "danger" : "warning", words: `The processors are ${cpuSlow ? "the hold-up" : "busy"}: ${reading.cpu.busyPercent}% in use${cpuWait !== null ? `, and work waited for them ${cpuWait}% of the last ten seconds` : ""}.${busiest ? ` The busiest is ${whose(busiest)}, at ${busiest.cpuPercent}% of one thread.` : ""}` });
  }
  const swapping = (reading.memory?.swapPagesPerSecond ?? 0) > 0;
  const memorySlow = (memoryWait ?? 0) >= 5 || (swapping && availablePercent !== null && availablePercent < 10);
  const memoryBusy = (memoryWait ?? 0) >= 1 || (availablePercent !== null && availablePercent < 10);
  if (memorySlow || memoryBusy) {
    const biggest = [...(reading.busiest ?? [])].sort((a, b) => b.memoryBytes - a.memoryBytes)[0];
    lines.push({ resource: "memory", status: memorySlow ? "danger" : "warning", words: `Memory is ${memorySlow ? "short and holding work up" : "running low"}: ${megabytes(reading.memory.availableBytes)} free${swapping ? `, swapping ${reading.memory.swapPagesPerSecond} pages a second` : ""}${memoryWait !== null && memoryWait > 0 ? `, everything waited for it ${memoryWait}% of the last ten seconds` : ""}.${biggest ? ` Of the busy processes, ${whose(biggest)} holds the most, ${megabytes(biggest.memoryBytes)}.` : ""}` });
  }
  const diskSlow = (ioWait ?? 0) >= 10 || (reading.cpu?.iowaitPercent ?? 0) >= 25;
  const diskBusy = (ioWait ?? 0) >= 3 || (reading.cpu?.iowaitPercent ?? 0) >= 10;
  if (diskSlow || diskBusy) {
    lines.push({ resource: "disk", status: diskSlow ? "danger" : "warning", words: `The disks are ${diskSlow ? "the hold-up" : "busy"}: the processors waited on them ${reading.cpu.iowaitPercent}% of the second${ioWait !== null ? `, and everything waited ${ioWait}% of the last ten seconds` : ""}.${disk ? ` The heaviest user is ${whose(disk)}, reading ${megabytes(disk.readBytesPerSecond)} and writing ${megabytes(disk.writeBytesPerSecond)} a second.` : ""}` });
  }
  const order = { danger: 0, warning: 1 };
  lines.sort((a, b) => order[a.status] - order[b.status]);
  if (lines.length === 0) {
    lines.push({ resource: "none", status: "good", words: `Nothing on this server is holding work up right now: the processors are ${reading.cpu?.busyPercent ?? 0}% in use, ${megabytes(reading.memory?.availableBytes ?? 0)} of memory is free, and the disks kept the processors waiting ${reading.cpu?.iowaitPercent ?? 0}% of the second. If something still feels slow, it is likely the network, or one app's own work.` });
  }
  return { verdict: lines.some((line) => line.status === "danger") ? "slow" : lines[0].status === "warning" ? "busy" : "clear", lines };
}

/**
 * Two readings a second apart. Every read is bounded: at most `maxProcesses` processes, a name of
 * 40 characters, five processes in each list.
 * @param {{ readProc?: (name: string) => Promise<string>, listPids?: () => Promise<string[]>, wait?: (ms: number) => Promise<void>, containerNames?: () => Promise<Map<string, string>>, now?: () => Date, elapsed?: () => number, intervalMs?: number, clockTicks?: number, pageBytes?: number, maxProcesses?: number }} [options]
 */
export async function inspectSlowness({
  readProc = (name) => readFile(`/proc/${name}`, "utf8"),
  listPids = async () => (await readdir("/proc")).filter((name) => /^\d+$/.test(name)),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  containerNames = async () => new Map(),
  now = () => new Date(),
  elapsed = () => performance.now(),
  intervalMs = 1_000,
  clockTicks = 100,
  pageBytes = 4096,
  maxProcesses = 4_000,
} = {}) {
  const at = now().toISOString();
  const firstStat = await readProc("stat").catch(() => null);
  const firstCpu = parseCpuLine(firstStat);
  if (!firstCpu) {
    return { at, available: false, explanation: { verdict: "unknown", lines: [{ resource: "none", status: "neutral", words: "This server does not offer the kernel's figures (/proc), so BoxPilot cannot tell what is holding it up." }] } };
  }
  const readText = (name) => readProc(name).catch(() => null);
  const sampleProcesses = async () => {
    const pids = (await listPids().catch(() => [])).slice(0, maxProcesses);
    const sampled = new Map();
    await Promise.all(pids.map(async (pid) => {
      const [stat, io] = await Promise.all([readText(`${pid}/stat`), readText(`${pid}/io`)]);
      const parsed = parsePidStat(stat);
      if (parsed) sampled.set(pid, { ...parsed, io: parsePidIo(io) });
    }));
    return sampled;
  };
  const [firstVm, firstProcesses] = await Promise.all([readText("vmstat"), sampleProcesses()]);
  const started = elapsed();
  await wait(intervalMs);
  const [secondStat, secondVm, meminfo, secondProcesses, cpuPressure, memoryPressure, ioPressure] = await Promise.all([
    readText("stat"), readText("vmstat"), readText("meminfo"), sampleProcesses(), readText("pressure/cpu"), readText("pressure/memory"), readText("pressure/io"),
  ]);
  const seconds = Math.max(0.2, (elapsed() - started) / 1000);
  const secondCpu = parseCpuLine(secondStat) ?? firstCpu;
  const total = Math.max(1, secondCpu.total - firstCpu.total);
  const idle = secondCpu.idle - firstCpu.idle;
  const iowait = secondCpu.iowait - firstCpu.iowait;
  const memory = Object.fromEntries([...String(meminfo ?? "").matchAll(/^(MemTotal|MemAvailable):\s+(\d+) kB$/gm)].map((match) => [match[1], Number(match[2]) * 1024]));
  const swapBefore = parseSwapPages(firstVm);
  const swapAfter = parseSwapPages(secondVm);

  const processes = [];
  for (const [pid, after] of secondProcesses) {
    const before = firstProcesses.get(pid);
    if (!before || before.name !== after.name) continue;
    const cpuPercent = round1(((after.ticks - before.ticks) / clockTicks / seconds) * 100);
    const readBytesPerSecond = before.io && after.io ? Math.max(0, after.io.readBytes - before.io.readBytes) / seconds : 0;
    const writeBytesPerSecond = before.io && after.io ? Math.max(0, after.io.writeBytes - before.io.writeBytes) / seconds : 0;
    processes.push({ pid: Number(pid), name: plain(after.name), cpuPercent: Math.max(0, cpuPercent), memoryBytes: after.rssPages * pageBytes, readBytesPerSecond, writeBytesPerSecond });
  }
  const busiest = processes.filter((process) => process.cpuPercent >= 1).sort((a, b) => b.cpuPercent - a.cpuPercent).slice(0, 5);
  const disk = processes.filter((process) => process.readBytesPerSecond + process.writeBytesPerSecond >= 1_048_576).sort((a, b) => (b.readBytesPerSecond + b.writeBytesPerSecond) - (a.readBytesPerSecond + a.writeBytesPerSecond)).slice(0, 5);
  // Only the few named are looked up: which container a process runs in, from its cgroup.
  const named = [...new Set([...busiest, ...disk])];
  if (named.length) {
    const names = await containerNames().catch(() => new Map());
    await Promise.all(named.map(async (process) => {
      const id = containerIdOf(await readText(`${process.pid}/cgroup`));
      process.container = id && names.get(id) ? plain(names.get(id), 60) : null;
    }));
  }

  const reading = {
    at,
    available: true,
    seconds: round1(seconds),
    cpu: { busyPercent: round1(Math.max(0, ((total - idle - iowait) / total) * 100)), iowaitPercent: round1(Math.max(0, (iowait / total) * 100)) },
    memory: {
      totalBytes: memory.MemTotal ?? null,
      availableBytes: memory.MemAvailable ?? null,
      swapPagesPerSecond: swapBefore !== null && swapAfter !== null ? Math.max(0, Math.round((swapAfter - swapBefore) / seconds)) : null,
    },
    pressure: { cpu: parsePressure(cpuPressure), memory: parsePressure(memoryPressure), io: parsePressure(ioPressure) },
    busiest,
    disk,
  };
  return { ...reading, explanation: explainSlowness(reading) };
}

/** `docker ps --no-trunc --format "{{.ID}} {{.Names}}"` as a map of full id to name. */
export function parseContainerNames(stdout) {
  const names = new Map();
  for (const line of String(stdout ?? "").split("\n").slice(0, 2_000)) {
    const match = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
    if (match) names.set(match[1], match[2]);
  }
  return names;
}
