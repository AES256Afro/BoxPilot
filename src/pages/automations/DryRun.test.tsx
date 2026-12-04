import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AutomationsPage from "./AutomationsPage";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const palette = [
  { operationId: "apt.refresh", title: "Refresh package lists", risk: "low", description: "", fields: [] },
  { operationId: "docker.prune", title: "Clean up Docker disk space", risk: "medium", description: "", fields: [] },
];
const alertTriggers = [{ id: "storage.root.full", words: "the root disk is nearly full" }, { id: "docker.restarting", words: "a container keeps restarting" }];
const nightly = {
  id: "flow-1", name: "Nightly", createdBy: "o", risk: "low", running: false, webhookEnabled: false,
  steps: [{ operationId: "apt.refresh", parameters: {} }], lastRunAt: null, lastResult: null, lastJobIds: [],
  frequency: null, minute: null, hour: null, weekday: null, enabled: true, nextDueAt: null, triggerFlowId: null, triggerAlert: null,
};
const report = {
  name: "Nightly", wouldRun: false, refusals: ["Approval mode is set to always ask, so flows cannot run: each step would need its own password"],
  steps: [
    { step: 1, operationId: "apt.refresh", title: "Refresh package lists", risk: "low", fillsIn: [], reads: [], condition: null, onFailure: "stop", retry: 1, problem: null },
    { step: 2, operationId: "docker.prune", title: "Clean up Docker disk space", risk: "medium", fillsIn: [], reads: ["refresh"], condition: { value: "{{ steps.refresh.changed }}", equals: true }, onFailure: "continue", retry: 0, problem: "it reads steps.refresh, which is not an earlier step's name" },
  ],
};

type Call = { url: string; init?: RequestInit };
function serve(flows: unknown[], other?: (url: string, init?: RequestInit) => Response | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    calls.push({ url, init });
    const answer = other?.(url, init);
    if (answer) return answer;
    if (url === "/api/v1/flows") return json({ flows, palette, shelf: [], alertTriggers });
    if (url === "/api/v1/flows/suggestions") return json({ suggestions: [] });
    if (url === "/api/v1/schedules") return json({ schedules: [] });
    if (url.includes("system.settings.inspect")) return json({ result: { timezone: "Etc/UTC" } });
    return json({ error: `unexpected ${url}` }, 500);
  }));
  return calls;
}

describe("a dry run (M64)", () => {
  it("shows what a saved automation's run would do, and every step that would stop it", async () => {
    const calls = serve([nightly], (url) => (url === "/api/v1/flows/flow-1/dry-run" ? json({ dryRun: report }) : undefined));
    render(<AutomationsPage csrfToken="csrf" />);
    fireEvent.click(await screen.findByRole("button", { name: "Dry run: Nightly" }));
    const sheet = await screen.findByRole("dialog", { name: "Nightly" });
    const shown = await within(sheet).findByRole("region", { name: "Dry run of Nightly" });
    expect(within(shown).getByText("1 step would stop it")).toBeTruthy();
    expect(within(shown).getByText(/always ask/)).toBeTruthy();
    expect(within(shown).getByText("Would stop the run: it reads steps.refresh, which is not an earlier step's name.")).toBeTruthy();
    expect(within(shown).getByText("If it fails, the run stops here, after 1 more try.")).toBeTruthy();
    expect(within(shown).getByText("If it fails, the run keeps going.")).toBeTruthy();
    expect(shown.textContent).toContain("Runs only when {{ steps.refresh.changed }} is true.");
    // A read: nothing was posted to run it.
    expect(calls.some((call) => call.init?.method === "POST")).toBe(false);
  });

  it("is not offered to a viewer, who cannot run one", async () => {
    serve([nightly]);
    render(<AutomationsPage csrfToken="csrf" role="viewer" />);
    expect(await screen.findByRole("heading", { level: 3, name: "Nightly" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dry run: Nightly" })).toBeNull();
    expect(screen.queryByRole("button", { name: "What Nightly reacts to" })).toBeNull();
  });

  it("checks the builder's steps before anything is saved, and forgets the answer when the steps change", async () => {
    const calls = serve([], (url, init) => (url === "/api/v1/flows/dry-run" && init?.method === "POST"
      ? json({ dryRun: { name: "Tidy", wouldRun: true, refusals: [], steps: [{ ...report.steps[0], operationId: "docker.prune", title: "Clean up Docker disk space", risk: "medium", retry: 0 }] } })
      : undefined));
    render(<AutomationsPage csrfToken="csrf" />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Build your own" }))[0]);
    const sheet = await screen.findByRole("dialog", { name: "Build your own" });
    fireEvent.change(within(sheet).getByLabelText("Automation name"), { target: { value: "Tidy" } });
    fireEvent.change(within(sheet).getByLabelText("Add a step"), { target: { value: "docker.prune" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Dry run" }));
    expect(await within(sheet).findByText("All 1 step would run")).toBeTruthy();
    const posted = calls.find((call) => call.url === "/api/v1/flows/dry-run")!;
    expect(JSON.parse(String(posted.init!.body))).toEqual({ name: "Tidy", steps: [{ operationId: "docker.prune", parameters: {} }] });
    expect((posted.init!.headers as Record<string, string>)["X-BoxPilot-CSRF"]).toBe("csrf");
    fireEvent.change(within(sheet).getByLabelText("Add a step"), { target: { value: "apt.refresh" } });
    expect(within(sheet).queryByText("All 1 step would run")).toBeNull();
  });
});

describe("an automation that reacts to a problem (M64)", () => {
  it("is armed from its card, says what it reacts to, and can be paused", async () => {
    let armed = false;
    const calls = serve([nightly], (url, init) => {
      if (url === "/api/v1/flows/flow-1" && init?.method === "PUT") { armed = true; return json({ flow: {} }); }
      if (url === "/api/v1/flows" && armed) return json({ flows: [{ ...nightly, triggerAlert: "storage.root.full" }], palette, shelf: [], alertTriggers });
      return undefined;
    });
    render(<AutomationsPage csrfToken="csrf" />);
    fireEvent.click(await screen.findByRole("button", { name: "What Nightly reacts to" }));
    const sheet = await screen.findByRole("dialog", { name: "Nightly" });
    fireEvent.change(within(sheet).getByLabelText("Runs when"), { target: { value: "storage.root.full" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(calls.some((call) => call.init?.method === "PUT")).toBe(true));
    expect(JSON.parse(String(calls.find((call) => call.init?.method === "PUT")!.init!.body))).toEqual({ triggerAlert: "storage.root.full" });
    expect(await screen.findByText("the root disk is nearly full")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pause reacting" })).toBeTruthy();
  });

  it("arrives armed when a ready-made one says what it reacts to", async () => {
    let created: unknown = null;
    const shelfItem = { slug: "free-space-when-full", name: "Free space when the disk fills", description: "Tidy.", steps: [{ operationId: "docker.prune", parameters: {} }], reactsTo: "storage.root.full" };
    serve([], (url, init) => {
      if (url === "/api/v1/flows" && init?.method === "POST") { created = JSON.parse(String(init.body)); return json({ flow: {} }); }
      if (url === "/api/v1/flows") return json({ flows: [], palette, shelf: [shelfItem], alertTriggers });
      return undefined;
    });
    render(<AutomationsPage csrfToken="csrf" />);
    fireEvent.click(await screen.findByRole("tab", { name: /Ready to use/ }));
    expect(await screen.findByText("Reacts when the root disk is nearly full")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add Free space when the disk fills" }));
    expect(await vi.waitFor(() => { if (!created) throw new Error("not yet"); return created; })).toEqual({ name: shelfItem.name, steps: shelfItem.steps, triggerAlert: "storage.root.full" });
    expect(await screen.findByText(/It runs when the root disk is nearly full, or when you run it\./)).toBeTruthy();
  });

  it("is chosen in the builder and sent with the draft", async () => {
    let created: unknown = null;
    serve([], (url, init) => {
      if (url === "/api/v1/flows" && init?.method === "POST") { created = JSON.parse(String(init.body)); return json({ flow: {} }); }
      return undefined;
    });
    render(<AutomationsPage csrfToken="csrf" />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Build your own" }))[0]);
    const sheet = await screen.findByRole("dialog", { name: "Build your own" });
    fireEvent.change(within(sheet).getByLabelText("Automation name"), { target: { value: "Tidy when full" } });
    fireEvent.change(within(sheet).getByLabelText(/^Reacts to/), { target: { value: "storage.root.full" } });
    fireEvent.change(within(sheet).getByLabelText("Add a step"), { target: { value: "docker.prune" } });
    fireEvent.click(within(sheet).getByRole("button", { name: "Save" }));
    expect(await vi.waitFor(() => { if (!created) throw new Error("not yet"); return created; })).toEqual({ name: "Tidy when full", steps: [{ operationId: "docker.prune", parameters: {} }], triggerAlert: "storage.root.full" });
  });
});
