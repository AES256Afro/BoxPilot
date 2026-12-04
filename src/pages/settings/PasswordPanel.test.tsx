import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PasswordSettings from "./PasswordPanel";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("password settings", () => {
  it("posts the current and new password and clears the form on success", async () => {
    let posted: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => { posted = init?.body as string; return new Response(JSON.stringify({ changed: true }), { status: 200, headers: { "Content-Type": "application/json" } }); }));
    render(<PasswordSettings csrfToken="csrf" />);
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "old password here" } });
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "new password here!" } });
    fireEvent.change(screen.getByLabelText("New password again"), { target: { value: "new password here!" } });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText(/Password changed/)).toBeTruthy();
    expect(JSON.parse(posted ?? "{}")).toEqual({ currentPassword: "old password here", newPassword: "new password here!" });
    expect((screen.getByLabelText("New password") as HTMLInputElement).value).toBe("");
  });

  it("sets a password with a second recovery code after a recovery-code sign-in", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input.toString();
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.endsWith("/auth/passkey")) return new Response(JSON.stringify({ passkeys: [], recoveryCodesRemaining: 9, signedInWith: "recovery-code" }), { status: 200, headers: { "Content-Type": "application/json" } });
      return new Response(JSON.stringify({ changed: true, recoveryCodesRemaining: 2 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    render(<PasswordSettings csrfToken="csrf" />);
    const code = await screen.findByLabelText("Another recovery code");
    expect(screen.queryByLabelText("Current password")).toBeNull();
    fireEvent.change(code, { target: { value: " AAAAA-BBBBB-CCCCC-DDDDD " } });
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "new password here!" } });
    fireEvent.change(screen.getByLabelText("New password again"), { target: { value: "new password here!" } });
    fireEvent.click(screen.getByRole("button", { name: "Set the new password" }));
    expect((await screen.findByText(/Password set/)).textContent).toBe("Password set. Other devices signed in as you were signed out. 2 recovery codes left; make new ones under Passkeys.");
    expect(calls.at(-1)).toEqual({ url: "/api/v1/auth/password/recover", body: { recoveryCode: "AAAAA-BBBBB-CCCCC-DDDDD", newPassword: "new password here!" } });
    // Done once: the panel is back to asking for the current password.
    expect(screen.getByLabelText("Current password")).toBeTruthy();
  });

  it("shows the server's error when the current password is wrong", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Current password is wrong" }), { status: 401, headers: { "Content-Type": "application/json" } })));
    render(<PasswordSettings csrfToken="csrf" />);
    fireEvent.change(screen.getByLabelText("Current password"), { target: { value: "wrong password!!" } });
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "new password here!" } });
    fireEvent.change(screen.getByLabelText("New password again"), { target: { value: "new password here!" } });
    fireEvent.click(screen.getByRole("button", { name: "Change password" }));
    expect(await screen.findByText("Current password is wrong")).toBeTruthy();
  });
});
