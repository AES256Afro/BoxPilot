import { describe, expect, it, vi } from "vitest";
import { createAptLists } from "./apt-lists.mjs";

const at = "2026-12-23T14:00:00.000Z";
function lists({ request = vi.fn(async () => ({ updated: true })), kept = null } = {}) {
  const settings = new Map(kept ? [["aptListsRead", kept]] : []);
  const store = { getSetting: (key, fallback) => settings.get(key) ?? fallback, setSetting: (key, value) => settings.set(key, value) };
  const clock = { now: new Date(at) };
  return { reader: createAptLists({ helper: { request }, store, now: () => clock.now }), request, settings, clock };
}
const report = (listsReadAt, problems = []) => ({ listsReadAt, problems });

describe("reading Ubuntu's package lists every hour", () => {
  it("dates the lists by its own read where Ubuntu left an older date", async () => {
    const { reader, request } = lists();
    expect(reader.dated(report("2026-12-22T06:00:00.000Z"))).toEqual(report("2026-12-22T06:00:00.000Z"));
    await reader.read();
    expect(request).toHaveBeenCalledWith("apt.lists.read", {}, expect.any(Object));
    expect(reader.dated(report("2026-12-22T06:00:00.000Z")).listsReadAt).toBe(at);
    expect(reader.dated(report(null)).listsReadAt).toBe(at);
    expect(reader.dated(report("2026-12-23T15:00:00.000Z")).listsReadAt).toBe("2026-12-23T15:00:00.000Z");
  });

  it("makes a failed read a problem until a later one worked, and keeps the last good date", async () => {
    const { reader, request, clock } = lists();
    await reader.read();
    clock.now = new Date("2026-12-23T15:00:00.000Z");
    request.mockRejectedValueOnce(new Error("apt-get update failed:\n E: Failed to fetch"));
    await reader.read();
    const after = reader.dated(report("2026-12-22T06:00:00.000Z", [{ source: "apt", message: "x" }]));
    expect(after.listsReadAt).toBe(at);
    expect(after.problems).toEqual([{ source: "apt", message: "x" }, { source: "lists", message: "Ubuntu's package lists could not be read: apt-get update failed: E: Failed to fetch" }]);
    // Refresh lists, pressed by a person afterwards, worked.
    expect(reader.dated(report("2026-12-23T15:05:00.000Z")).problems).toEqual([]);
  });

  it("reads once for two who ask, and not again for lists read a moment ago", async () => {
    const { reader, request, clock } = lists();
    await Promise.all([reader.ask(), reader.ask()]);
    await reader.ask();
    expect(request).toHaveBeenCalledTimes(1);
    clock.now = new Date("2026-12-23T14:20:00.000Z");
    await reader.ask();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not keep somebody waiting behind a long job", async () => {
    const { reader } = lists({ request: vi.fn(() => new Promise(() => {})), kept: { readAt: "2026-12-23T12:00:00.000Z", failedAt: null, error: null } });
    expect(await reader.ask({ waitMs: 5 })).toMatchObject({ readAt: "2026-12-23T12:00:00.000Z" });
  });
});
