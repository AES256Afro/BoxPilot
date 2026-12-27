import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import NetworkPage from "./NetworkPage";
import { mockFetch, now, tailnet, topology } from "./testData";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });
const openTailnet = () => window.history.replaceState(null, "", "/?view=network&tab=tailnet");

describe("the Network page's Tailnet tab", () => {
  it("offers the exit node and the subnet router as one tailscale.set, with its tier", async () => {
    const staged: Record<string, unknown> = {};
    openTailnet();
    mockFetch({}, staged);
    render(<NetworkPage csrfToken="csrf" now={now} />);
    const panel = await screen.findByRole("region", { name: "Tailscale" });
    await within(panel).findByText("homebox.example.ts.net", { selector: ".ui-kv__value" });
    const apply = within(panel).getByRole("button", { name: "Apply" });
    expect(apply.getAttribute("data-risk")).toBe("medium");
    expect((apply as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(panel).getByLabelText(/exit node/));
    fireEvent.click(within(panel).getByLabelText(/subnet router/));
    fireEvent.click(apply);
    expect(await screen.findByText("Medium risk")).toBeTruthy();
    expect(screen.getByText(/--advertise-routes=192\.168\.1\.0\/24/)).toBeTruthy();
    await waitFor(() => expect(staged["tailscale.set"]).toEqual({ parameters: { exitNode: true, subnetRouter: true } }));
  });

  it("says what is offered and what still waits for approval in the admin console", async () => {
    openTailnet();
    mockFetch({ "/api/v1/network/topology": { ...topology, tailscale: { ...topology.tailscale, exitNodeAdvertised: true, advertisedRoutes: ["192.168.1.0/24"], approvedRoutes: [] } } });
    render(<NetworkPage csrfToken="csrf" now={now} />);
    expect(await screen.findByText("waiting for approval: 192.168.1.0/24")).toBeTruthy();
    expect((screen.getByLabelText(/exit node/) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("link", { name: "Approve in the Tailscale admin console" })).toBeTruthy();
  });

  it("says the server is not on a tailnet, and leaves the options off", async () => {
    openTailnet();
    mockFetch({
      "/api/v1/network/topology": { ...topology, tailscale: { ...topology.tailscale, connected: false, dnsName: null, address: null } },
      "/api/v1/network/tailnet": { available: false, connected: false, self: null, peers: [] },
    });
    render(<NetworkPage csrfToken="csrf" now={now} />);
    expect(await screen.findByText("Not on a tailnet")).toBeTruthy();
    // It says how to join, rather than sending the owner to Ops, whose checklist sends them back here.
    expect(screen.getByLabelText("Join a tailnet").textContent).toContain("sudo tailscale up");
    expect((screen.getByLabelText(/exit node/) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText("Tailscale is not on this server")).toBeTruthy();
  });

  it("lists every device with how it is reached, and leaves the options out for a viewer", async () => {
    openTailnet();
    mockFetch();
    render(<NetworkPage csrfToken="csrf" role="viewer" now={now} />);
    const table = await screen.findByRole("table", { name: "Every device on your tailnet" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("homebox"),
      expect.stringContaining("Direct"),
      expect.stringContaining("last seen 3 hours ago"),
    ]);
    expect(screen.getByText(`2 of ${1 + tailnet.peers.length} online`)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
  });

  // The page's clock is 2026-08-16T12:00Z.
  const withKey = (key: Record<string, unknown>, more: Record<string, unknown> = {}) => ({ "/api/v1/network/tailnet": { ...tailnet, key: { known: true, expiresAt: null, signInNeeded: false, ...key }, loginUrl: null, ...more } });
  const signedOut = (loginUrl: string | null, expiresAt: string | null = "2026-08-15T09:00:00.000Z") => ({
    ...withKey({ expiresAt, signInNeeded: true }, { connected: false, peers: [], loginUrl }),
    "/api/v1/network/topology": { ...topology, tailscale: { ...topology.tailscale, connected: false } },
  });
  const show = async (responses: Record<string, unknown>, role = "owner") => {
    openTailnet();
    mockFetch(responses);
    render(<NetworkPage csrfToken="csrf" role={role} now={now} />);
    return screen.findByRole("region", { name: "Tailscale" });
  };
  const keyRow = (panel: HTMLElement) => within(panel).findByText("Key expires").then((label) => label.closest(".ui-kv__item") as HTMLElement);

  it("shows when the key expires, with no notice while that is far off", async () => {
    const row = await keyRow(await show(withKey({ expiresAt: "2026-11-20T12:00:00.000Z" })));
    expect(row.textContent).toContain("in 96 days");
    expect(row.dataset.status).toBeUndefined();
    expect(screen.queryByText(/Tailscale key expires on/)).toBeNull();
  });

  it("says a key with expiry turned off never expires, and nothing when it was not read", async () => {
    expect((await keyRow(await show(withKey({})))).textContent).toBe("Key expiresNever");
    cleanup();
    const panel = await show(withKey({ known: false }));
    await within(panel).findByText("Exit node");
    expect(within(panel).queryByText("Key expires")).toBeNull();
  });

  it.each([["2026-08-28T12:00:00.000Z", "warning"], ["2026-08-18T12:00:00.000Z", "danger"]])("warns before %s and links the page that stops it expiring", async (expiresAt, status) => {
    const panel = await show(withKey({ expiresAt }), "viewer");
    expect((await keyRow(panel)).dataset.status).toBe(status);
    expect(within(panel).getByText(/^This server's Tailscale key expires on/)).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "Open Machines in the Tailscale admin console" }).getAttribute("href")).toBe("https://login.tailscale.com/admin/machines");
  });

  it("gives the sign-in link once the key has expired, in place of the steps to join", async () => {
    const panel = await show(signedOut("https://login.tailscale.com/a/0123456789ab"));
    const link = await within(panel).findByRole("link", { name: "Sign in at login.tailscale.com" });
    expect(link.getAttribute("href")).toBe("https://login.tailscale.com/a/0123456789ab");
    expect(within(panel).getByText("signed out")).toBeTruthy();
    expect(screen.getByText("Tailscale signed out")).toBeTruthy();
    expect(screen.queryByText("Not on a tailnet")).toBeNull();
  });

  it("gives the command that prints a link when Tailscale has none yet", async () => {
    const panel = await show(signedOut(null, null));
    expect((await within(panel).findByLabelText("Sign in to Tailscale again")).textContent).toContain("sudo tailscale up --force-reauth");
    expect(within(panel).getByText(/or it was removed from the tailnet/)).toBeTruthy();
    expect(within(panel).getByRole("link", { name: "Open Machines in the Tailscale admin console" })).toBeTruthy();
  });

  it("tells a viewer who can sign it in, with no link and no command", async () => {
    const panel = await show(signedOut(null), "viewer");
    expect(await within(panel).findByText("An operator or the owner can sign it in from this page.")).toBeTruthy();
    expect(within(panel).queryByRole("link")).toBeNull();
    expect(within(panel).queryByLabelText("Sign in to Tailscale again")).toBeNull();
  });
});
