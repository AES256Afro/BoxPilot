import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DriveTestPanel, driveTestWords, type DriveTest } from "./DriveTestPanel";
import type { StorageReport } from "./types";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const clean: DriveTest = {
  name: "media", mountpoint: "/mnt/media", disk: "/dev/sda", testedAt: "2026-12-27T17:00:00.000Z", verdict: "clean",
  sampled: 2000, bytesRead: 2000 * 1024 ** 2, slowBlocks: 0, stopped: null, failingSectors: 0, newlyFound: 0, oldPlaces: 0, oldLastAt: null,
  damagedFiles: [], damagedFilesystem: false, filesComplete: true, smartRead: true,
  before: { remapped: 0, unreadable: 0, mediaErrors: null }, after: { remapped: 0, unreadable: 0, mediaErrors: null }, link: { resets: 0, disconnects: 0, lastAt: null },
};
const failing: DriveTest = { ...clean, verdict: "failing", failingSectors: 5, newlyFound: 2, oldPlaces: 1, stopped: "damage", damagedFiles: ["/films/one.mkv"], filesComplete: false, before: { remapped: 62, unreadable: 13, mediaErrors: null }, after: { remapped: 117, unreadable: 17, mediaErrors: null } };
const report = { fstab: [{ managedName: "media", mountpoint: "/mnt/media" }] } as unknown as StorageReport;
const answer = (tests: DriveTest[], status = 200) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(status === 200 ? { tests } : { error: "Not allowed" }), { status, headers: { "Content-Type": "application/json" } })));

describe("what a drive test found", () => {
  it("says where the failing sectors are from, and that the drive got worse during the test", () => {
    const words = driveTestWords(failing).join(" ");
    expect(words).toContain("5 sectors or more did not read: 3 where it had failed before, 2 in places not known before.");
    expect(words).toContain("The drive remapped 55 more sectors during the test (62 to 117). It lists 17 sectors it cannot read.");
    expect(words).toContain("1 earlier error is old: that place reads now.");
    expect(words).toContain("The test stopped early, to spare the drive, once this was clear.");
  });

  it("says an old error is old, and since when", () => {
    const at = "2026-12-11T12:00:00.000Z";
    const words = driveTestWords({ ...clean, verdict: "old", oldPlaces: 7, oldLastAt: at }).join(" ");
    expect(words).toBe(`Every place tested reads: 2,000 places spread over the disk, and the 7 that failed before. The last of those errors was about ${new Date(at).toLocaleDateString()}.`.replace("2,000", (2000).toLocaleString()));
  });

  it("does not say every sector is fine when the drive's own count says otherwise", () => {
    expect(driveTestWords({ ...clean, verdict: "failing", after: { remapped: 0, unreadable: 3, mediaErrors: null } })[0]).toBe("Every place tested reads, but the drive's own count of bad sectors says it is failing.");
  });

  it("puts a USB reset on the cable and not on the disk", () => {
    expect(driveTestWords({ ...clean, verdict: "link", link: { resets: 1, disconnects: 1, lastAt: "2026-12-19T12:00:00.000Z" } }).join(" ")).toMatch(/reset or lost 2 times in the last 30 days, last on .*: that is the cable, the dock or its power/);
  });
});

describe("the panel", () => {
  it("names the damaged files, and that there may be more", async () => {
    answer([failing]);
    render(<DriveTestPanel report={report} />);
    expect(await screen.findByText("Failing now")).toBeTruthy();
    expect(screen.getByText("/films/one.mkv")).toBeTruthy();
    expect(screen.getByText("1 damaged file, and there may be more")).toBeTruthy();
  });

  it("is not there before a test, for a drive that is gone, or for a viewer", async () => {
    for (const [tests, status] of [[[], 200], [[{ ...clean, name: "gone" }], 200], [[clean], 403]] as Array<[DriveTest[], number]>) {
      answer(tests, status);
      const { container } = render(<DriveTestPanel report={report} />);
      await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/v1/storage/drive-tests"));
      await Promise.resolve();
      expect(container.textContent).toBe("");
      cleanup();
    }
  });
});
