import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openViewEvent } from "../../activityEvents";
import { ProtectPath } from "./ProtectPath";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const item = (id: string, title: string, done: boolean, extra: Record<string, unknown> = {}) => ({ id, title, detail: `${title}: detail`, done, optional: false, view: "backups", group: "protect", ...extra });
const checklist = (items: ReturnType<typeof item>[]) => ({
  done: 0, total: 5, items: [item("tailscale", "Reach BoxPilot from anywhere", false, { group: undefined }), ...items],
  protect: { steps: items.map((entry) => entry.id), done: items.filter((entry) => entry.done).length },
});
const steps = [
  item("backups", "Keep a copy of your backups off this box", true),
  item("first-backup", "Back up your apps", false),
  item("restore-drill", "Rehearse a restore", false, { appId: "immich", view: "catalog" }),
  item("notifications", "Get alerts on your phone", false, { view: "settings" }),
  item("recovery-kit", "Save the recovery kit", false, { view: "repairs" }),
];

describe("Protect this server in ten minutes", () => {
  it("walks the steps in order, marks the next, and opens the place each is done", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(checklist(steps))));
    const opened: Array<{ view: string; options: unknown }> = [];
    const listen = (event: Event) => opened.push((event as CustomEvent).detail);
    window.addEventListener(openViewEvent, listen);
    try {
      render(<ProtectPath role="owner" />);
      const list = await screen.findByRole("list");
      const rows = within(list).getAllByRole("listitem");
      expect(rows.map((row) => row.querySelector("strong")?.textContent)).toEqual(["Keep a copy of your backups off this box", "Back up your apps", "Rehearse a restore", "Get alerts on your phone", "Save the recovery kit"]);
      // Only the essentials of protection: the rest of the checklist is not here.
      expect(screen.queryByText("Reach BoxPilot from anywhere")).toBeNull();
      expect(rows[1].getAttribute("aria-current")).toBe("step");
      expect(within(rows[0]).queryByRole("button")).toBeNull();
      expect(screen.getByText("1 of 5")).toBeTruthy();
      fireEvent.click(within(rows[1]).getByRole("button", { name: "Back up the apps" }));
      fireEvent.click(within(rows[2]).getByRole("button", { name: "Rehearse a restore" }));
      fireEvent.click(within(rows[3]).getByRole("button", { name: "Set up alerts" }));
      fireEvent.click(within(rows[4]).getByRole("button", { name: "Save the kit" }));
      expect(opened).toEqual([
        { view: "backups", options: { tab: "apps" } },
        { view: "catalog", options: { app: "immich", sheet: "backups" } },
        { view: "settings", options: { tab: "notifications" } },
        { view: "repairs", options: {} },
      ]);
    } finally {
      window.removeEventListener(openViewEvent, listen);
    }
  });

  it("leaves the owner's steps to the owner", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json(checklist(steps))));
    render(<ProtectPath role="operator" />);
    const rows = within(await screen.findByRole("list")).getAllByRole("listitem");
    expect(within(rows[3]).queryByRole("button")).toBeNull();
    expect(within(rows[3]).getByText("The owner does this")).toBeTruthy();
    expect(within(rows[1]).getByRole("button", { name: "Back up the apps" })).toBeTruthy();
  });

  it("says when every step is done, and when the steps could not be read", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ error: "helper down" }, 503)).mockResolvedValue(json(checklist(steps.map((entry) => ({ ...entry, done: true }))))));
    render(<ProtectPath role="owner" />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByText("This server is protected")).toBeTruthy();
    expect(screen.getByText("5 of 5")).toBeTruthy();
  });
});
