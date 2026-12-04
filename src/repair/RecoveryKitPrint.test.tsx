import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AwaySheetPanel, RecoveryKitPaper } from "./RecoveryKitPrint";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const kit = {
  generatedAt: "2026-12-04T10:00:00.000Z", product: { name: "BoxPilot", version: "1.255.0" },
  summary: { verified: 5, actionRequired: 1, operatorChecks: 1, total: 8 },
  recoveryOrder: [{ order: 1, title: "Get the server back", instruction: "Install Ubuntu Server." }, { order: 2, title: "Get back in privately", instruction: "Bring up Tailscale." }],
  cloudCopy: { configured: true, provider: "b2", config: ["[boxpilot]", "type = b2", "password = <the output of: rclone obscure 'your passphrase'>"], notes: ["Leave password2 out."] },
  externalItems: ["The cloud copy's encryption passphrase"],
};

describe("the recovery kit on paper (M61)", () => {
  it("puts the away sheet first, then the rebuild order and the cloud copy, and no secret", () => {
    render(<RecoveryKitPaper kit={kit} away={{ contact: "Sam, 555 0100", notes: "Server: hall cupboard.\nDrive: desk drawer.", updatedAt: null }} host="homebox" />);
    const paper = screen.getByTestId("kit-print");
    // Drawn beside the app, not inside it, so print CSS can hide everything else.
    expect(paper.parentElement).toBe(document.body);
    const pages = [...paper.querySelectorAll(".kit-print__page")].map((page) => page.querySelector("h1")?.textContent);
    expect(pages).toEqual(["If I'm not around", "Rebuilding this server"]);
    expect(paper.textContent).toContain("Sam, 555 0100");
    expect([...paper.querySelectorAll(".kit-print__words")].map((words) => words.textContent)).toEqual(["Sam, 555 0100", "Server: hall cupboard.\nDrive: desk drawer."]);
    expect([...paper.querySelectorAll(".kit-print__order li")].map((step) => step.textContent)).toEqual(["Get the server back. Install Ubuntu Server.", "Get back in privately. Bring up Tailscale."]);
    expect(paper.textContent).toContain("5 of 8 recovery checks verified, 1 to sort out");
    expect(paper.textContent).toContain("<the output of: rclone obscure 'your passphrase'>");
  });

  it("says when nobody is named, and leaves out the cloud copy when there is none", () => {
    render(<RecoveryKitPaper kit={{ ...kit, cloudCopy: { ...kit.cloudCopy, configured: false } }} away={null} host="homebox" />);
    const paper = screen.getByTestId("kit-print");
    expect(paper.textContent).toContain("Nobody is named yet.");
    expect(paper.textContent).not.toContain("Opening the cloud copy");
  });
});

describe("the away sheet", () => {
  it("reads, changes and saves the owner's words", async () => {
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") { sent.push(JSON.parse(String(init.body))); return json({ ...(sent.at(-1) as object), updatedAt: "2026-12-04T11:00:00.000Z" }); }
      return json({ contact: "Sam", notes: "", updatedAt: null });
    }));
    const onChange = vi.fn();
    render(<AwaySheetPanel csrfToken="csrf" onChange={onChange} />);
    const contact = await screen.findByDisplayValue("Sam");
    const save = screen.getByRole("button", { name: "Save the sheet" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(contact, { target: { value: "Sam, 555 0100" } });
    fireEvent.change(screen.getByLabelText("What they should know"), { target: { value: "Server: hall cupboard." } });
    fireEvent.click(save);
    expect(await screen.findByText("Saved. It is the first page of the printed kit.")).toBeTruthy();
    expect(sent).toEqual([{ contact: "Sam, 555 0100", notes: "Server: hall cupboard." }]);
    expect(onChange).toHaveBeenLastCalledWith({ contact: "Sam, 555 0100", notes: "Server: hall cupboard.", updatedAt: "2026-12-04T11:00:00.000Z" });
  });

  it("says why a save was refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => (init?.method === "PUT" ? json({ error: "The notes are at most 4000 characters", code: "invalid_setting" }, 400) : json({ contact: "", notes: "", updatedAt: null }))));
    render(<AwaySheetPanel csrfToken="csrf" />);
    fireEvent.change(await screen.findByLabelText("Who to call"), { target: { value: "Sam" } });
    fireEvent.click(screen.getByRole("button", { name: "Save the sheet" }));
    expect(await screen.findByText("The notes are at most 4000 characters")).toBeTruthy();
  });
});
