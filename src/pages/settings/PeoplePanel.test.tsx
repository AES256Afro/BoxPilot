import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PeopleSettings from "./PeoplePanel";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const addForm = () => {
  const value = (label: string) => (screen.getByLabelText(label) as HTMLInputElement | HTMLSelectElement).value;
  return { username: value("New user name"), newPassword: value("New account password"), role: value("New account role"), password: value("Your owner password") };
};

describe("people settings", () => {
  it("lists accounts and adds an operator with the owner's password", async () => {
    let posted: string | undefined;
    const people = [{ id: "o1", username: "admin", role: "owner", createdAt: "2026-08-01T00:00:00Z" }];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/api/v1/people") && init?.method === "POST") { posted = init.body as string; people.push({ id: "o2", username: "sam", role: "operator", createdAt: "2026-08-21T00:00:00Z" }); return json({ account: people[1] }, 201); }
      if (url.endsWith("/api/v1/people")) return json({ people, roles: ["owner", "operator", "viewer"] });
      if (url.endsWith("/api/v1/network/reachability")) return json({ ways: [{ id: "tailnet", label: "From anywhere on your tailnet", url: "https://homebox.tail1234.ts.net", scope: "tailnet", encrypted: true, trusted: true }, { id: "odd", label: "Not an address", url: "javascript:alert(1)" }] });
      return json({ error: `unexpected ${url}` }, 500);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<PeopleSettings csrfToken="csrf" />);
    expect(await screen.findByText("admin")).toBeTruthy();
    // What an operator is, in things a person does, not in tiers.
    expect(screen.getByText("Runs backups, updates, installs and single firewall rules; cannot turn the firewall off, erase or restore, or change settings and people.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("New user name"), { target: { value: "sam" } });
    fireEvent.change(screen.getByLabelText("New account password"), { target: { value: "sams long password" } });
    fireEvent.change(screen.getByLabelText("Your owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    expect(await screen.findByText("sam")).toBeTruthy();
    expect(JSON.parse(posted ?? "{}")).toEqual({ username: "sam", newPassword: "sams long password", role: "operator", password: "correct horse battery" });
    // Said beside the form that added them, since the table above may be out of view.
    const form = screen.getByRole("form", { name: "Add a person" });
    await waitFor(() => expect(form.textContent).toContain("sam can sign in now, as an operator, with the password you set."));
    // And where: the addresses BoxPilot answers on, each with Copy; nothing that is not an address.
    expect(await screen.findByText("https://homebox.tail1234.ts.net")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Copy/ })).toBeTruthy();
    expect(form.textContent).not.toContain("javascript:");
    expect(addForm()).toEqual({ username: "", newPassword: "", role: "operator", password: "" });
  });

  it.each<{ typed: string; next: Record<string, string>; left: ReturnType<typeof addForm> }>([
    { typed: "everything", next: { "New user name": "kim", "New account password": "kims long password", "New account role": "owner" }, left: { username: "kim", newPassword: "kims long password", role: "owner", password: "" } },
    // Sam's password is not kim's, and the role is the one on screen, not the operator an empty form starts with.
    { typed: "only the name", next: { "New user name": "kim" }, left: { username: "kim", newPassword: "", role: "viewer", password: "" } },
  ])("keeps what was typed for the next person while the one before was being saved ($typed)", async ({ next, left }) => {
    let saved!: () => void;
    const saving = new Promise<void>((resolve) => { saved = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") { await saving; return json({ account: { id: "p2", username: "sam", role: "viewer" } }, 201); }
      if (input.toString().endsWith("/api/v1/people")) return json({ people: [{ id: "o1", username: "admin", role: "owner", createdAt: "2026-08-01T00:00:00Z" }] });
      return json({ ways: [] });
    }));
    render(<PeopleSettings csrfToken="csrf" />);
    await screen.findByText("admin");
    const fill = (fields: Record<string, string>) => { for (const [label, value] of Object.entries(fields)) fireEvent.change(screen.getByLabelText(label), { target: { value } }); };
    fill({ "New user name": "sam", "New account password": "sams long password", "New account role": "viewer", "Your owner password": "correct horse battery" });
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    fill(next);
    saved();
    expect(await screen.findByText(/^sam can sign in now, as a viewer/)).toBeTruthy();
    expect(addForm()).toEqual(left);
  });

  it("says a refused addition beside the Add form, and puts focus back when a confirmation is cancelled", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/api/v1/people") && init?.method === "POST") return json({ error: "That user name is taken." }, 409);
      if (url.endsWith("/api/v1/people")) return json({ people: [{ id: "o1", username: "admin", role: "owner", createdAt: "2026-08-01T00:00:00Z" }, { id: "p2", username: "sam", role: "viewer", createdAt: "2026-08-01T00:00:00Z" }] });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<PeopleSettings csrfToken="csrf" />);
    await screen.findByText("sam");
    fireEvent.change(screen.getByLabelText("New user name"), { target: { value: "sam" } });
    fireEvent.change(screen.getByLabelText("New account password"), { target: { value: "sams long password" } });
    fireEvent.change(screen.getByLabelText("Your owner password"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    const form = screen.getByRole("form", { name: "Add a person" });
    await waitFor(() => expect(form.textContent).toContain("That user name is taken."));
    // Disable, then Cancel: focus goes back to the Disable button that asked.
    const disable = screen.getAllByRole("button", { name: "Disable" })[1];
    disable.focus();
    fireEvent.click(disable);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(disable));
  });

  it("keeps a role chosen for someone else while the change before it is still being saved", async () => {
    let saved!: () => void;
    const saving = new Promise<void>((resolve) => { saved = resolve; });
    const people = [{ id: "p2", username: "sam", role: "viewer", createdAt: "2026-08-01T00:00:00Z" }, { id: "p3", username: "kim", role: "viewer", createdAt: "2026-08-01T00:00:00Z" }];
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT") { await saving; people[0].role = "operator"; return json({ account: people[0] }); }
      return json({ people });
    }));
    render(<PeopleSettings csrfToken="csrf" />);
    await screen.findByText("sam");
    fireEvent.change(screen.getByRole("combobox", { name: "Role for sam" }), { target: { value: "operator" } });
    fireEvent.change(screen.getByLabelText("Your password, to confirm this change"), { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Make sam an operator" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Role for kim" }), { target: { value: "owner" } });
    saved();
    await waitFor(() => expect((screen.getByRole("combobox", { name: "Role for sam" }) as HTMLSelectElement).value).toBe("operator"));
    await waitFor(() => expect((screen.getAllByRole("button", { name: "Disable" })[0] as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole("button", { name: "Make kim an owner" })).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "Role for kim" }) as HTMLSelectElement).value).toBe("owner");
  });

  it("asks for the owner password in a masked field, never a native prompt", async () => {
    // window.prompt showed the owner password in clear text and froze every script on the page
    // while open — including the harness that reviews these pages, which is how it was found.
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, options?: RequestInit) => {
      calls.push({ method: options?.method ?? "GET", url: String(url), body: options?.body ? JSON.parse(String(options.body)) : null });
      if (!options?.method || options.method === "GET") return { ok: true, json: async () => ({ people: [{ id: "p2", username: "sam", role: "viewer", createdAt: "2026-08-01T00:00:00Z" }] }) };
      return { ok: true, json: async () => ({}) };
    }));
    const promptSpy = vi.fn();
    vi.stubGlobal("prompt", promptSpy);
    render(<PeopleSettings csrfToken="csrf" />);
    await screen.findByText("sam");

    fireEvent.click(screen.getByText("Disable"));
    expect(promptSpy).not.toHaveBeenCalled();
    // the confirmation names the person and takes the password masked
    expect(screen.getByText(/They keep their history/)).toBeTruthy();
    const field = screen.getByLabelText("Your password, to confirm this change") as HTMLInputElement;
    expect(field.type).toBe("password");
    fireEvent.change(field, { target: { value: "owner-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Disable sam" }));
    await waitFor(() => expect(calls.some((call) => call.method === "DELETE" && (call.body as { password?: string })?.password === "owner-secret")).toBe(true));
  });

  // Disabling said the account could be re-enabled, and nothing on the page could do it.
  it("re-enables a disabled account in the role chosen, with the owner's password", async () => {
    const people = [{ id: "o1", username: "admin", role: "owner", createdAt: "2026-08-01T00:00:00Z" }, { id: "p2", username: "sam", role: "disabled", createdAt: "2026-08-01T00:00:00Z" }];
    let put: { url: string; body: unknown } | null = null;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      if (url.endsWith("/api/v1/people/p2") && init?.method === "PUT") { put = { url, body: JSON.parse(String(init.body)) }; people[1] = { ...people[1], role: "operator" }; return json({ account: people[1] }); }
      if (url.endsWith("/api/v1/people")) return json({ people });
      return json({ error: `unexpected ${url}` }, 500);
    }));
    render(<PeopleSettings csrfToken="csrf" />);
    fireEvent.click(await screen.findByRole("button", { name: "Re-enable sam" }));
    expect(screen.getByText(/Re-enable/, { selector: ".settings-confirm__what" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Role when re-enabled"), { target: { value: "operator" } });
    fireEvent.change(screen.getByLabelText("Your password, to confirm this change"), { target: { value: "owner-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Re-enable sam as an operator" }));
    await waitFor(() => expect(put).toEqual({ url: "/api/v1/people/p2", body: { role: "operator", password: "owner-secret" } }));
    expect(await screen.findByRole("combobox", { name: "Role for sam" })).toBeTruthy();
  });
});
