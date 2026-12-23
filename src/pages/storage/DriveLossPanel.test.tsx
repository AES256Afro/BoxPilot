import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DriveLossPanel } from "./DriveLossPanel";
import type { DeviceRow, StorageReport } from "./types";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const device = (path: string, depth: number, mountpoints: string[], extra: Partial<DeviceRow> = {}): DeviceRow => ({
  path, type: depth === 0 ? "disk" : "part", sizeBytes: null, fstype: depth ? "ext4" : null, uuid: null, label: null, model: null, transport: null,
  mountpoints, readOnly: false, removable: false, depth, protected: false, protectedReason: null, volumeGroup: null, logicalVolume: null, holdsVolumeGroups: [], mountedBelow: [], ...extra,
});
const mount = (target: string, source: string) => ({ target, source, fstype: "ext4", sizeBytes: null, usedBytes: null, availableBytes: null });
const report: StorageReport = {
  devices: [device("/dev/sda", 0, [], { model: "System SSD" }), device("/dev/sda2", 1, ["/"]), device("/dev/sdb", 0, [], { model: "Media HDD" }), device("/dev/sdb1", 1, ["/mnt/media"])],
  mounts: [mount("/", "/dev/sda2"), mount("/mnt/media", "/dev/sdb1")],
  fstab: [], volumeGroups: [], shares: [], tools: { cifs: false, nfs: false, smbclient: false, showmount: false },
};

describe("if a disk died right now, on Storage", () => {
  it("reads which apps have a backup and the copies kept elsewhere, and says each disk's verdict", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = input.toString();
      if (url.endsWith("/app.backup.protection/inspect")) return json({ operation: "app.backup.protection", result: { available: true, apps: [{ id: "jellyfin", name: "Jellyfin", newestAt: "2026-12-03T02:00:00Z" }] } });
      if (url.endsWith("/settings/cloud-destination")) return json({ destination: { provider: "b2" }, lastSync: { completedAt: "2026-12-02T03:00:00Z" } });
      if (url.endsWith("/host.snapshot.inspect/inspect")) return json({ error: "Operators only" }, 403);
      return json({ destination: null, lastSync: null });
    }));
    render(<DriveLossPanel report={report} mapApps={[{ id: "jellyfin", name: "Jellyfin", paths: ["/mnt/media/films"] }, { id: "immich", name: "Immich", paths: ["/mnt/media/photos"] }]} sambaShares={[{ name: "media", path: "/mnt/media" }]} />);
    const panel = screen.getByRole("region", { name: "If a disk died right now" });
    expect(await within(panel).findByText(/its backup of/)).toBeTruthy();
    const [system, media] = within(panel).getAllByRole("listitem").filter((item) => item.classList.contains("storage-loss__disk"));
    expect(within(system).getByText("comes back")).toBeTruthy();
    expect(system.textContent).toContain("comes back from the copy off this server");
    expect(within(media).getByText("loses data")).toBeTruthy();
    expect(media.textContent).toContain("Immich's data in /mnt/media/photos: no copy anywhere else; lost for good.");
    expect(media.textContent).toContain("The files shared as media in /mnt/media: not known, since BoxPilot keeps no copy of a shared folder");
    expect(media.textContent).toContain("Shares that stop answering until it is replaced: media.");
    expect(within(panel).getByText("1 would lose data")).toBeTruthy();
  });

  it("does not say everything comes back when part of it is not known", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ error: "unavailable" }, 503)));
    render(<DriveLossPanel report={report} mapApps={[]} sambaShares={[{ name: "media", path: "/mnt/media" }] as never} />);
    const panel = screen.getByRole("region", { name: "If a disk died right now" });
    expect(await within(panel).findByText("2 not fully known")).toBeTruthy();
    expect(within(panel).queryByText("everything comes back")).toBeNull();
    expect(panel.textContent).not.toContain("lost for good");
  });
});
