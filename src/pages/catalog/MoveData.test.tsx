import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigSheet } from "./ConfigSheet";
import { MoveDataSheet } from "./MoveDataSheet";
import type { LiveState, Manifest } from "./types";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const media = { id: "media", label: "Media", container: "/data", path: null, hostPath: "/srv/media", readOnly: false, backup: false, configurable: true, description: null };
const config = { id: "config", label: "Config", container: "/config", path: "config", hostPath: null, readOnly: false, backup: true, configurable: true, description: null };
const manifest = { id: "films", name: "Films", category: "Media", description: "", website: null, icon: null, risk: "low", notes: null, image: { reference: "x:1", version: null, digestPinned: false }, ports: [], volumes: [media, config], env: [], health: { kind: "running", stableSeconds: 1, timeoutSeconds: 1 } } as unknown as Manifest;
const live = { state: { values: { ports: {}, env: {}, volumes: { media: "/mnt/old/films" } } } } as unknown as LiveState;
const overview = {
  mounts: [{ target: "/mnt/big", availableBytes: 4 * 1024 ** 4 }, { target: "/mnt/boxpilot-backup", availableBytes: 1 }, { target: "/mnt/share-nas", availableBytes: 1 }],
  fstab: [
    { mountpoint: "/mnt/big", managedName: "big" },
    { mountpoint: "/mnt/boxpilot-backup", managedName: "boxpilot-backup" },
    { mountpoint: "/mnt/share-nas", managedName: "share-nas" },
    { mountpoint: "/mnt/away", managedName: "away" },
    { mountpoint: "/", managedName: null },
  ],
};

describe("moving an app's data to another drive (M64)", () => {
  it("offers only drives in this server that are mounted now, never the backup drive, and sends the choice", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(overview)));
    const onSubmit = vi.fn();
    render(<MoveDataSheet manifest={manifest} live={live} volume={media} onSubmit={onSubmit} onCancel={() => {}} />);
    const sheet = await screen.findByRole("dialog", { name: /Films: Media/ });
    const drive = await within(sheet).findByLabelText("Drive");
    expect([...(drive as HTMLSelectElement).options].map((option) => option.value)).toEqual(["big"]);
    expect(within(sheet).getByText("4.0 TiB free at /mnt/big")).toBeTruthy();
    expect(sheet.textContent).toContain("/mnt/old/films");
    expect(sheet.textContent).toContain("/mnt/big/films/media");
    fireEvent.click(within(sheet).getByRole("button", { name: /Move the data/ }));
    expect(onSubmit).toHaveBeenCalledWith({ drive: "big", folder: "films/media" });
  });

  it("will not send a folder name that climbs out or goes too deep", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(overview)));
    const onSubmit = vi.fn();
    render(<MoveDataSheet manifest={manifest} live={live} volume={media} onSubmit={onSubmit} onCancel={() => {}} />);
    const sheet = await screen.findByRole("dialog", { name: /Films: Media/ });
    const folder = await within(sheet).findByLabelText("New folder");
    for (const bad of ["../etc", "/etc", ".hidden", "a/b/c/d/e"]) {
      fireEvent.change(folder, { target: { value: bad } });
      expect((within(sheet).getByRole("button", { name: /Move the data/ }) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.submit(folder.closest("form")!);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("says so when there is no drive to move it to", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ mounts: [], fstab: [] })));
    render(<MoveDataSheet manifest={manifest} live={live} volume={media} onSubmit={() => {}} onCancel={() => {}} />);
    expect(await screen.findByText("No drive to move it to")).toBeTruthy();
  });

  it("is offered beside a folder in an installed app's settings, not at install, and not for BoxPilot's own folder", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (input.toString() === "/api/v1/storage/overview" ? json(overview) : json({ ok: true, result: {} }))));
    const onMoveData = vi.fn();
    const { unmount } = render(<ConfigSheet manifest={manifest} live={live} mode="reconfigure" csrfToken="c" onSubmit={() => {}} onCancel={() => {}} onMoveData={onMoveData} />);
    fireEvent.click(await screen.findByRole("button", { name: "Move Media to another drive" }));
    expect(onMoveData).toHaveBeenCalledWith("media");
    expect(screen.queryByRole("button", { name: "Move Config to another drive" })).toBeNull();
    unmount();
    render(<ConfigSheet manifest={manifest} live={null} mode="install" csrfToken="c" onSubmit={() => {}} onCancel={() => {}} onMoveData={onMoveData} />);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Move Media to another drive" })).toBeNull();
  });
});
