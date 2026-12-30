import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openViewEvent } from "../../activityEvents";
import DriveFiles, { useFilePlace, type FilePlace } from "./DriveFiles";

beforeEach(() => { window.history.replaceState(null, "", "/?view=storage&files=media"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const GiB = 1024 ** 3;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const entry = (name: string, more: Record<string, unknown> = {}) => ({ name, kind: "folder", bytes: null, modifiedAt: "2026-01-02T10:00:00Z", blocked: null, ...more });
const mirror = { by: "backups", words: "BoxPilot keeps its backups here. Delete old ones on the Backups page." };
const listing = (more: Record<string, unknown> = {}) => ({
  drive: { name: "media", mountpoint: "/mnt/media", source: "/dev/sdb1", fstype: "ext4", readOnly: false, sizeBytes: 4000 * GiB, freeBytes: 1000 * GiB },
  folder: "", left: 0, more: false, finished: true, blocked: null, usesUnknown: null,
  entries: [entry("films", { blocked: { by: "app", words: "Jellyfin uses this." } }), entry("boxpilot-local-mirror", { blocked: mirror }), entry("old-laptop"), entry("torrents"), entry("notes.txt", { kind: "file", bytes: 4096 }), entry("shortcut", { kind: "link" })], ...more,
});
const size = (name: string, bytes: number | null, more: Record<string, unknown> = {}) => ({ name, kind: "folder", bytes, files: 12, finished: true, blocked: null, copyOf: null, ...more });
const sizes = [size("films", 900 * GiB), size("boxpilot-local-mirror", 600 * GiB), size("old-laptop", 412 * GiB, { copyOf: "archive" }), size("torrents", 96 * GiB, { finished: false })];
const trash = { readOnly: false, left: 0, sizeBytes: 4000 * GiB, freeBytes: 1000 * GiB, items: [
  { id: "20261230T100000Z-00000001", name: "old.mkv", from: "films/old.mkv", deletedAt: "2026-12-30T10:00:00Z", kind: "file", bytes: 8 * GiB, files: 1, finished: true, partly: false },
  { id: "20261229T100000Z-00000002", name: "half", from: "half", deletedAt: "2026-12-29T10:00:00Z", kind: "folder", bytes: 9 * GiB, files: 3, finished: true, partly: true },
] };

interface Call { id: string; verb: string; parameters: Record<string, unknown> }
/** Answers each read by its operation, and stages every job; what was asked is in `calls`. */
function server(answers: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  const all: Record<string, unknown> = {
    "storage.files.list": listing(), "storage.files.trash.list": trash,
    "storage.files.measure": ({ names }: { names?: string[] }) => ({ items: [...sizes, size("notes.txt", 4096, { kind: "file", files: 1 })].filter((item) => (names ? names.includes(item.name) : item.kind === "folder")) }), ...answers,
  };
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const [, id, verb] = /operations\/([\w.-]+)\/(run|jobs)/.exec(String(url)) ?? [];
    if (!id) return json({});
    const { parameters = {} } = JSON.parse(String(init?.body ?? "{}")) as { parameters?: Record<string, unknown> };
    calls.push({ id, verb: verb!, parameters });
    if (verb === "jobs") return json({ job: { id: "job-1", type: `op:${id}`, title: id, state: "awaiting_approval", risk: "medium", error: null, result: null, steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: false, elevated: false, mode: "tiered", reason: "" } }, 201);
    const answer = typeof all[id] === "function" ? (all[id] as (parameters: Record<string, unknown>) => unknown)(parameters) : all[id];
    return answer instanceof Response ? answer : json({ operation: id, result: answer });
  }));
  return calls;
}
function Shown({ role = "owner", onChanged = () => {} }: { role?: string; onChanged?: () => void }) {
  const [place, setPlace] = useFilePlace();
  return place ? <DriveFiles csrfToken="csrf" role={role} place={place} onPlace={setPlace} onChanged={onChanged} /> : <p>The tabs</p>;
}
const row = (text: string) => screen.getAllByRole("row").find((entry) => entry.textContent?.includes(text)) as HTMLElement;
const names = () => screen.getAllByRole("row").slice(1).map((entry) => /films|boxpilot-local-mirror|old-laptop|torrents|notes\.txt|shortcut/.exec(entry.textContent ?? "")?.[0]);

describe("the files on a drive", () => {
  it("lists what takes the most room first, once the folders are measured", async () => {
    const calls = server();
    render(<Shown />);
    await screen.findByText("412.0 GiB");
    expect(names()).toEqual(["films", "boxpilot-local-mirror", "old-laptop", "torrents", "notes.txt", "shortcut"]);
    expect(row("torrents").textContent).toContain("more than 96.0 GiB not finished");
    expect(row("old-laptop").textContent).toContain("copy of archive");
    expect(calls.filter((call) => call.id === "storage.files.measure").map((call) => call.parameters)).toEqual([{ drive: "media", seconds: 20 }]);
    // Longer, for only the ones not finished.
    fireEvent.click(screen.getByRole("button", { name: "Measure for up to 2 minutes" }));
    await waitFor(() => expect(calls.at(-1)?.parameters).toEqual({ drive: "media", names: ["torrents"], seconds: 110 }));
  });

  it("offers no tick for what stays, says why, and opens Backups for the backups", async () => {
    server();
    render(<Shown />);
    await screen.findByText("412.0 GiB");
    expect((screen.getByLabelText("Select films") as HTMLInputElement).disabled).toBe(true);
    expect(row("films").textContent).toContain("Jellyfin uses this.");
    const opened = vi.fn();
    window.addEventListener(openViewEvent, opened);
    fireEvent.click(within(row("boxpilot-local-mirror")).getByRole("button", { name: "Open Backups" }));
    window.removeEventListener(openViewEvent, opened);
    expect((opened.mock.calls[0]![0] as CustomEvent).detail.view).toBe("backups");
    fireEvent.click(screen.getByLabelText("Select everything that can be deleted"));
    expect(screen.getByText(/items selected/).textContent).toContain("4 items selected, more than 508.0 GiB");
  });

  it("measures the ticked items again and shows each with its size before the approval", async () => {
    const calls = server();
    render(<Shown />);
    await screen.findByText("412.0 GiB");
    fireEvent.click(screen.getByLabelText("Select old-laptop"));
    fireEvent.click(screen.getByLabelText("Select notes.txt"));
    fireEvent.click(screen.getByRole("button", { name: /^Delete…/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Delete 2 items from media");
    expect(dialog.textContent).toContain("old-laptop: folder with 12 files, 412.0 GiB. BoxPilot copied the drive archive into this folder.");
    expect(dialog.textContent).toContain("Together they take 412.0 GiB. The drive has that room again after you empty the trash.");
    expect(calls.filter((call) => call.id === "storage.files.measure").at(-1)?.parameters).toEqual({ drive: "media", names: ["old-laptop", "notes.txt"], seconds: 20 });
    await waitFor(() => expect(calls.find((call) => call.verb === "jobs")).toEqual({ id: "storage.files.trash", verb: "jobs", parameters: { drive: "media", names: ["old-laptop", "notes.txt"] } }));
  });

  it("starts nothing when an item has become one that stays", async () => {
    const calls = server({ "storage.files.measure": ({ names: asked }: { names?: string[] }) => ({ items: asked ? [size("old-laptop", 1, { blocked: { by: "app", words: "Plex uses this." } })] : sizes }) });
    render(<Shown />);
    await screen.findByText("412.0 GiB");
    fireEvent.click(screen.getByLabelText("Select old-laptop"));
    fireEvent.click(screen.getByRole("button", { name: /^Delete…/ }));
    expect(await screen.findByText("old-laptop is not deleted here. Plex uses this.")).toBeTruthy();
    expect(calls.some((call) => call.verb === "jobs")).toBe(false);
  });

  it("opens a folder, goes up by its path, and follows the browser's Back button", async () => {
    const calls = server({ "storage.files.list": ({ folder = "" }: { folder?: string }) => (folder ? listing({ folder, entries: [entry("Pictures")] }) : listing()) });
    render(<Shown />);
    fireEvent.click(await screen.findByRole("button", { name: "Open the folder old-laptop" }));
    expect(await screen.findByRole("button", { name: "Open the folder Pictures" })).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get("folder")).toBe("old-laptop");
    expect(calls.some((call) => call.id === "storage.files.list" && call.parameters.folder === "old-laptop")).toBe(true);
    fireEvent.click(within(screen.getByRole("navigation", { name: "Folder" })).getByRole("button", { name: "media" }));
    expect(await screen.findByRole("button", { name: "Open the folder torrents" })).toBeTruthy();
    act(() => { window.history.replaceState(null, "", "/?view=storage&tab=shares"); window.dispatchEvent(new PopStateEvent("popstate")); });
    expect(screen.getByText("The tabs")).toBeTruthy();
  });

  it("says once why nothing in a folder can be deleted, and when the apps are not known", async () => {
    server({ "storage.files.list": listing({ blocked: mirror, entries: [entry("app-backups", { blocked: mirror })] }) });
    render(<Shown />);
    expect(await screen.findByText("Files in this folder are not deleted here")).toBeTruthy();
    expect(screen.getAllByText(/BoxPilot keeps its backups here/)).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /^Delete…/ })).toBeNull();
    cleanup();
    server({ "storage.files.list": listing({ usesUnknown: "Docker did not answer, so BoxPilot cannot tell which folders the apps use." }) });
    render(<Shown />);
    expect(await screen.findByText("Nothing can be deleted now")).toBeTruthy();
    expect((screen.getByLabelText("Select old-laptop") as HTMLInputElement).disabled).toBe(true);
  });

  it("shows the reason when the drive cannot be read, and reads it again on request", async () => {
    let down = true;
    server({ "storage.files.list": () => (down ? json({ error: "Nothing is mounted at /mnt/media now" }, 500) : listing()) });
    render(<Shown />);
    expect(await screen.findByText("Nothing is mounted at /mnt/media now")).toBeTruthy();
    expect(screen.queryByText("This folder is empty.")).toBeNull();
    down = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("412.0 GiB")).toBeTruthy();
  });

  it("lets an operator look and gives them nothing to delete with", async () => {
    server();
    render(<Shown role="operator" />);
    await screen.findByText("412.0 GiB");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Delete/ })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Trash/ }));
    expect(await screen.findByText("old.mkv")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Put|Empty|for good/ })).toBeNull();
  });
});

describe("a drive's trash", () => {
  beforeEach(() => { window.history.replaceState(null, "", "/?view=storage&files=media&trash=1"); });

  it("puts an item back, and not one that is partly deleted", async () => {
    const calls = server();
    render(<Shown />);
    expect((await screen.findByText("From films"))).toBeTruthy();
    expect(row("half").textContent).toContain("Partly deleted. It cannot be put back.");
    expect(screen.queryByRole("button", { name: /Put half back/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Put old\.mkv back/ }));
    await waitFor(() => expect(calls.find((call) => call.verb === "jobs")).toEqual({ id: "storage.files.restore", verb: "jobs", parameters: { drive: "media", ids: ["20261230T100000Z-00000001"] } }));
  });

  it("empties exactly the items it lists, after the drive's name is typed", async () => {
    const calls = server();
    render(<Shown />);
    fireEvent.click(await screen.findByRole("button", { name: /^Empty trash…/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Deletes these 2 items for good and frees 17.0 GiB. This cannot be undone.");
    expect(dialog.textContent).toMatch(/Type media exactly as shown/);
    await waitFor(() => expect(calls.find((call) => call.verb === "jobs")?.parameters).toEqual({ drive: "media", ids: ["20261230T100000Z-00000001", "20261229T100000Z-00000002"] }));
  });
});

describe("the place in the address", () => {
  it("is taken only for a drive's name", () => {
    let place: FilePlace | null = null;
    const Read = () => { [place] = useFilePlace(); return null; };
    for (const [query, expected] of [["files=media&folder=a/b", { drive: "media", folder: "a/b", trash: false }], ["files=share-nas&trash=1", { drive: "share-nas", folder: "", trash: true }], ["files=../etc", null], ["", null]] as const) {
      window.history.replaceState(null, "", `/?view=storage&${query}`);
      render(<Read />); cleanup();
      expect(place).toEqual(expected);
    }
  });
});
