import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfTestPanel } from "./SelfTestPanel";
import { driveHealthFrom } from "./types";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const disks = driveHealthFrom({ storage: { smart: { disks: [
  { device: "/dev/sda", health: "healthy", reason: "ok", selfTest: { latest: { kind: "short", result: "passed", hours: 4990 }, running: null } },
  { device: "/dev/sdb", health: "critical", reason: "ok", selfTest: { latest: { kind: "long", result: "failed", hours: 12 }, running: null } },
  { device: "/dev/nvme0n1", health: "healthy", reason: "ok", selfTest: { latest: null, running: { remainingPercent: 70 } } },
  { device: "/dev/sdc", health: "unavailable", reason: "usb-bridge-unsupported", selfTest: null },
  { device: "/dev/sdd", health: "healthy", reason: "ok" },
] } } });

function serve(schedules: unknown[]) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: input.toString(), init });
    if (input.toString() === "/api/v1/schedules" && !init?.method) return json({ schedules });
    return json({ ok: true }, init?.method === "POST" ? 201 : 200);
  }));
  return calls;
}

describe("disk self-tests on Storage → Drives (M64)", () => {
  it("says what each disk's last test found, leaving out disks that cannot answer", async () => {
    serve([]);
    render(<SelfTestPanel csrfToken="c" role="owner" disks={disks} onRun={() => {}} />);
    const panel = await screen.findByRole("region", { name: "Disk self-tests" });
    expect(within(panel).getByText(`A short test passed, at ${(4990).toLocaleString()} hours powered on`)).toBeTruthy();
    expect(within(panel).getByText(/A long test failed: the disk found a place it cannot read/)).toBeTruthy();
    expect(within(panel).getByText("Testing itself now, 70% to go")).toBeTruthy();
    expect(within(panel).getByText("No self-test recorded")).toBeTruthy();
    expect(panel.textContent).not.toContain("/dev/sdc");
  });

  it("starts a test on every disk, and is not offered to a viewer", async () => {
    serve([]);
    const onRun = vi.fn();
    const { unmount } = render(<SelfTestPanel csrfToken="c" role="operator" disks={disks} onRun={onRun} />);
    fireEvent.click(await screen.findByRole("button", { name: /Long test now/ }));
    expect(onRun).toHaveBeenCalledWith("long");
    unmount();
    render(<SelfTestPanel csrfToken="c" role="viewer" disks={disks} onRun={onRun} />);
    await screen.findByRole("region", { name: "Disk self-tests" });
    expect(screen.queryByRole("button", { name: /Short test now/ })).toBeNull();
    expect((screen.getByRole("switch", { name: /A short self-test every week/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps a weekly test as a schedule for every disk, and removes it again", async () => {
    let calls = serve([]);
    const { unmount } = render(<SelfTestPanel csrfToken="c" role="owner" disks={disks} onRun={() => {}} />);
    const toggle = await screen.findByRole("switch", { name: /A short self-test every week/ });
    await vi.waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(calls.some((call) => call.init?.method === "POST")).toBe(true));
    const posted = calls.find((call) => call.init?.method === "POST")!;
    expect(JSON.parse(String(posted.init!.body))).toEqual({ operationId: "storage.smart.selftest", parameters: { device: "all", kind: "short" }, frequency: "weekly", weekday: 0, hour: 3, minute: 30, spread: true });
    expect((posted.init!.headers as Record<string, string>)["X-BoxPilot-CSRF"]).toBe("c");
    unmount();
    calls = serve([{ id: "sch-1", operationId: "storage.smart.selftest", parameters: { subject: "all" }, cadence: "every Sunday at 03:30" }]);
    render(<SelfTestPanel csrfToken="c" role="owner" disks={disks} onRun={() => {}} />);
    const on = await screen.findByRole("switch", { name: /A short self-test every week/ });
    await vi.waitFor(() => expect(on.getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText(/every Sunday at 03:30/)).toBeTruthy();
    fireEvent.click(on);
    await vi.waitFor(() => expect(calls.some((call) => call.init?.method === "DELETE" && call.url === "/api/v1/schedules/sch-1")).toBe(true));
  });
});
