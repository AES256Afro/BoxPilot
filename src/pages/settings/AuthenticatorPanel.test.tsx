import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AuthenticatorPanel from "./AuthenticatorPanel";
import { confirmAuthenticator, fetchPasskeyStatus, removeAuthenticator, startAuthenticator } from "../../passkey";
import { AuthError } from "../../auth";

vi.mock("../../passkey", () => ({
  fetchPasskeyStatus: vi.fn(),
  startAuthenticator: vi.fn(),
  confirmAuthenticator: vi.fn(),
  removeAuthenticator: vi.fn(),
}));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const off = { passkeys: [], recoveryCodesRemaining: 10, authenticator: { enabled: false, addedAt: null } };
const on = { passkeys: [], recoveryCodesRemaining: 10, authenticator: { enabled: true, addedAt: "2026-12-04T10:00:00.000Z" } };

describe("the authenticator app panel", () => {
  it("adds one with the password, shows the key once in groups, and turns it on with a code", async () => {
    vi.mocked(fetchPasskeyStatus).mockResolvedValue(off);
    vi.mocked(startAuthenticator).mockResolvedValue({ secret: "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", uri: "otpauth://totp/BoxPilot:alex?secret=ABCDEFGHIJKLMNOPQRSTUVWXYZ234567&issuer=BoxPilot", waitMinutes: 15 });
    vi.mocked(confirmAuthenticator).mockRejectedValueOnce(new AuthError("That code is not right.", "authenticator_rejected")).mockResolvedValueOnce(on.authenticator);
    render(<AuthenticatorPanel csrfToken="csrf" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add an authenticator app" }));
    const password = screen.getByLabelText("Your password, to add an authenticator app");
    expect(document.activeElement).toBe(password);
    fireEvent.change(password, { target: { value: "correct horse battery" } });
    fireEvent.click(screen.getByRole("button", { name: "Show the key" }));
    await waitFor(() => expect(startAuthenticator).toHaveBeenCalledWith("csrf", "correct horse battery"));
    expect(await screen.findByText("ABCD EFGH IJKL MNOP QRST UVWX YZ23 4567")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in an authenticator app" }).getAttribute("href")).toMatch(/^otpauth:\/\/totp\/BoxPilot:alex\?/);
    const turnOn = screen.getByRole("button", { name: "Turn it on" }) as HTMLButtonElement;
    expect(turnOn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("The code the app shows now"), { target: { value: "123 456" } });
    fireEvent.click(turnOn);
    expect(await screen.findByText("That code is not right.")).toBeTruthy();
    // A wrong code leaves the key on screen to try again.
    expect(screen.getByText("ABCD EFGH IJKL MNOP QRST UVWX YZ23 4567")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn it on" }));
    expect(await screen.findByText(/The authenticator app is on/)).toBeTruthy();
    expect(confirmAuthenticator).toHaveBeenLastCalledWith("csrf", "123456");
    expect(screen.queryByText("ABCD EFGH IJKL MNOP QRST UVWX YZ23 4567")).toBeNull();
    expect(screen.getByRole("button", { name: "Remove the authenticator app" })).toBeTruthy();
  });

  it("removes one only with the password, and Keep it leaves it on", async () => {
    vi.mocked(fetchPasskeyStatus).mockResolvedValue(on);
    vi.mocked(removeAuthenticator).mockResolvedValue(off.authenticator);
    render(<AuthenticatorPanel csrfToken="csrf" />);
    expect(await screen.findByText(/^On since/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove the authenticator app" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep it" }));
    expect(removeAuthenticator).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove the authenticator app" }));
    const remove = screen.getByRole("button", { name: "Remove" }) as HTMLButtonElement;
    expect(remove.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Your password, to remove the authenticator app"), { target: { value: "correct horse battery" } });
    fireEvent.click(remove);
    expect(await screen.findByText(/was removed/)).toBeTruthy();
    expect(removeAuthenticator).toHaveBeenCalledWith("csrf", "correct horse battery");
    expect(screen.getByRole("button", { name: "Add an authenticator app" })).toBeTruthy();
  });

  it("says when its state could not be read, with Try again", async () => {
    vi.mocked(fetchPasskeyStatus).mockRejectedValueOnce(new Error("Could not load passkeys")).mockResolvedValueOnce(off);
    render(<AuthenticatorPanel csrfToken="csrf" />);
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Add an authenticator app" })).toBeTruthy();
  });
});
