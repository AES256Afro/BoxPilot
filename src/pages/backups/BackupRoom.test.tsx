import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import BackupRoom, { type BackupUsage } from "./BackupRoom";
import { SessionProvider } from "../../ownerPassword";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const gib = 1024 ** 3;
const usage: BackupUsage = {
  measuredAt: "2026-12-30T12:00:00.000Z", all: { server: 5, drive: 0, warnGib: 100 }, alwaysKept: 3,
  ranges: { server: [3, 30], drive: [3, 1000], warnGib: [1, 100_000] },
  places: { server: { answered: true, reason: null, freeBytes: 400 * gib, totalBytes: 900 * gib }, drive: { answered: true, reason: null, freeBytes: 114 * gib, totalBytes: 1800 * gib, addedPerDayBytes: 9 * gib, fullInDays: 12 } },
  apps: [
    { id: "plex", limits: { server: 5, drive: 0, warnGib: 100, own: false }, server: { copies: 5, beforeChange: 0, bytes: 5 * gib, over: false }, drive: { copies: 120, beforeChange: 3, bytes: 123 * gib, over: true } },
    { id: "pi-hole", limits: { server: 5, drive: 30, warnGib: 0, own: true }, server: null, drive: { copies: 30, beforeChange: 0, bytes: gib, over: false } },
  ],
};
const archive = (day: number, keptBecause: string | null = null) => ({ artifact: `202612${String(day).padStart(2, "0")}T030000Z.tar.gz`, createdAt: `2026-12-${String(day).padStart(2, "0")}T03:00:00.000Z`, sizeBytes: gib, beforeChange: false, keptBecause });

function world({ role = "owner", answer = usage }: { role?: string; answer?: unknown } = {}) {
  const asked: Array<{ id: string; parameters: Record<string, unknown> }> = [];
  const staged: Array<{ id: string; parameters: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url.endsWith("/operations/app.backups.usage/inspect")) return json({ result: answer });
    const [, id, kind] = url.match(/\/operations\/([a-z.-]+)\/(run|jobs)$/) ?? [];
    if (!id) return json({ error: `unexpected ${url}` }, 404);
    const { parameters } = JSON.parse(String(init?.body)) as { parameters: Record<string, unknown> };
    if (kind === "jobs") {
      staged.push({ id, parameters });
      return json({ job: { id: "job-1", type: `op:${id}`, title: id, state: "awaiting_approval", risk: "medium", error: null, result: null, steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: false, elevated: false, mode: "tiered", reason: "" } }, 202);
    }
    asked.push({ id, parameters });
    if (id === "app.backups.limits.preview") return json({ result: Number(parameters.drive) > 0
      ? { copies: 90, bytes: 90 * gib, going: [{ place: "drive", id: "plex", copies: 90, bytes: 90 * gib, oldestAt: "2026-08-01T03:00:00.000Z", newestAt: "2026-11-01T03:00:00.000Z" }], drive: { answered: true, reason: null } }
      : { copies: 0, bytes: 0, going: [], drive: { answered: true, reason: null } } });
    return json({ result: { archives: [archive(1), archive(2), archive(3), archive(28, "newest"), archive(29, "newest"), archive(30, "newest")] } });
  }));
  render(<SessionProvider value={{ role, passwordless: false } as never}><BackupRoom csrfToken="csrf" role={role} names={new Map([["plex", "Plex"], ["pi-hole", "Pi-hole"]])} reload={0} onChanged={() => {}} /></SessionProvider>);
  return { asked, staged };
}

describe("The room the backups take", () => {
  it("shows each app's room, warns when the drive is full soon, and marks an app over its size", async () => {
    world();
    expect(await screen.findByText("The backup drive is full in about 12 days")).toBeTruthy();
    const plex = screen.getByText("Plex").closest("tr")!;
    expect(within(plex).getByText("over 100 GiB")).toBeTruthy();
    expect(within(plex).getByText("123 backups")).toBeTruthy();
    expect(within(plex).getByText(/all on the drive, 5 here/)).toBeTruthy();
    expect(screen.getByText("its own limits")).toBeTruthy();
  });

  it("says what a limit deletes before it can be saved, and sends the numbers typed", async () => {
    const { asked, staged } = world();
    fireEvent.click(await screen.findByRole("button", { name: "Set limits for all apps…" }));
    const save = () => screen.getByRole<HTMLButtonElement>("button", { name: "Save limits…" });
    expect(save().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Backups kept on the backup drive"), { target: { value: "2" } });
    expect(screen.getByText("Choose numbers inside the limits.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Backups kept on the backup drive"), { target: { value: "30" } });
    expect(save().disabled).toBe(true);
    expect(await screen.findByText(/Deletes 90 old backups now and frees/)).toBeTruthy();
    expect(asked.at(-1)).toEqual({ id: "app.backups.limits.preview", parameters: { server: 5, drive: 30, warnGib: 100 } });
    fireEvent.click(save());
    await waitFor(() => expect(staged).toEqual([{ id: "app.backups.limits.set", parameters: { server: 5, drive: 30, warnGib: 100 } }]));
  });

  it("puts an app back to the limits for all apps by sending none of its own", async () => {
    const { staged } = world();
    fireEvent.click(await screen.findByRole("button", { name: "Limits for Pi-hole" }));
    fireEvent.click(screen.getByRole("button", { name: "Use the limits for all apps" }));
    await waitFor(() => expect(staged).toEqual([{ id: "app.backups.limits.set", parameters: { id: "pi-hole" } }]));
  });

  it("deletes the number of oldest asked for, by name, and never one that has to stay", async () => {
    const { staged } = world();
    fireEvent.click(await screen.findByRole("button", { name: "Delete the oldest backups of Plex" }));
    const count = await screen.findByLabelText("How many of the oldest");
    // Ten are asked for by default, three may go.
    expect(screen.getByRole("button", { name: "Delete 3 backups…" })).toBeTruthy();
    fireEvent.change(count, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete 2 backups…" }));
    await waitFor(() => expect(staged).toEqual([{ id: "app.backups.oldest.delete", parameters: { id: "plex", place: "drive", names: [archive(1).artifact, archive(2).artifact] } }]));
  });

  it("lets an operator see the room and change nothing", async () => {
    world({ role: "operator" });
    expect(await screen.findByText("Plex")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /limits|oldest/i })).toBeNull();
  });

  it("says so when the answer cannot be read, and offers to try again", async () => {
    world({ answer: {} });
    expect(await screen.findByText("The room the backups take could not be read")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });
});
