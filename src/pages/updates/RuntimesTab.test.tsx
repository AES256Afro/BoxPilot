import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeRow, RuntimesReport } from "./RuntimesTab";
import type { ToolRow, ToolsReport } from "./ToolsPanel";
import UpdatesPage from "./UpdatesPage";

beforeEach(() => { window.history.replaceState(null, "", "/?tab=runtimes"); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const row = (more: Partial<RuntimeRow>): RuntimeRow => ({ id: "node", kind: "node", role: "boxpilot", line: 24, name: "Node.js 24", installed: "24.19.0", source: "nodejs.org", folder: "/opt/node-v24.19.0", npm: "11.17.0", globals: [{ name: "pnpm", version: "11.2.0" }], newest: "24.24.0", newestDate: "2026-12-07", support: { until: "2028-04-30", days: 494, state: "ok" }, state: "behind", reason: null, security: true, action: { operationId: "runtime.node.update", parameters: { version: "24.24.0" } }, remove: null, ...more });
const python = row({ id: "python3.14", kind: "python", role: "ubuntu", line: "3.14", name: "Python 3.14", installed: "3.14.4-1ubuntu0.2", upstream: "3.14.4", source: "Ubuntu package", folder: null, npm: null, globals: undefined, newest: "3.14.4-1ubuntu0.2", newestDate: null, upstreamNewest: "3.14.11", inUse: true, state: "current", security: false, action: null });
const tool = (more: Partial<ToolRow>): ToolRow => ({ id: "npm:boxpilot:typescript", kind: "npm", name: "typescript", target: "boxpilot", owner: null, where: "Node.js 24", page: "https://www.npmjs.com/package/typescript?activeTab=versions", installed: "6.0.2", newest: "6.0.4", state: "behind", step: "patch", reason: null, note: null, action: { operationId: "runtime.npm.update", parameters: { target: "boxpilot", name: "typescript", version: "6.0.4" } }, major: null, ...more });
const noTools: ToolsReport = { rows: [], offers: [], unwatched: [], counts: { current: 0, behind: 0, held: 0, unknown: 0 }, error: null, problems: [], failed: 0, readAt: "2026-12-23T14:00:00.000Z" };
const report = (more: Partial<RuntimesReport> = {}): RuntimesReport => ({
  rows: [row({}), python], offers: [{ id: "node26", kind: "node", line: 26, name: "Node.js 26", newest: "26.15.1", newestDate: "2026-12-17", support: { until: "2029-04-30", days: 859, state: "ok" }, action: { operationId: "runtime.node.install", parameters: { version: "26.15.1" } } }],
  newestLine: { node: "26.15.1", php: null, python: null }, ubuntuNode: null, kept: [], problems: [], switch: null,
  sources: [{ id: "node", name: "nodejs.org", about: "Node.js releases", page: "https://nodejs.org/en/about/previous-releases", readAt: "2026-12-23T14:00:00.000Z", error: null, failedAt: null }],
  counts: { current: 1, behind: 1, held: 0, unknown: 0 }, tools: noTools, generatedAt: "2026-12-23T14:10:00.000Z", ...more,
});

function serve(answer: () => Response, calls: Array<{ url: string; body?: BodyInit | null }> = []) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    calls.push({ url, body: init?.body });
    if (url.startsWith("/api/v1/runtimes")) return answer();
    if (url.endsWith("/operations/apt.upgradable.inspect/inspect")) return json({ result: { count: 0, upgradable: [] } });
    const staging = /\/operations\/([a-z.]+)\/jobs$/.exec(url);
    if (staging) return json({ job: { id: "job-1", type: `op:${staging[1]}`, state: "awaiting_approval", risk: "medium", steps: [], approvals: [] }, approval: { tier: "medium", passwordRequired: false } }, 201);
    return json({ error: "no" }, 500);
  }));
  return calls;
}
const rowOf = async (name: string) => (await screen.findByText(name, { selector: "strong" })).closest("tr")!;

describe("Updates, Runtimes", () => {
  it("shows each runtime with its state, and moves BoxPilot's Node through an approval that says what happens", async () => {
    const calls = serve(() => json(report()));
    render(<UpdatesPage csrfToken="csrf-token" />);
    const node = await rowOf("Node.js 24");
    expect(within(node).getByText("Security update").closest(".ui-chip")?.getAttribute("data-status")).toBe("warning");
    expect(within(node).getByRole("link", { name: "24.24.0" }).getAttribute("href")).toBe("https://nodejs.org/en/blog/release/v24.24.0");
    expect(within(await rowOf("Python 3.14")).getByText("Up to date")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Runtimes.*1 behind/ })).toBeTruthy();
    // The count of global packages opens to their names, each a link.
    expect(within(node).getByRole("link", { name: "pnpm", hidden: true }).getAttribute("href")).toBe("https://www.npmjs.com/package/pnpm");
    const update = within(node).getByRole("button", { name: "Update Node.js 24" });
    expect(update.getAttribute("data-risk")).toBe("medium");
    fireEvent.click(update);
    expect(await screen.findByText(/If BoxPilot is not well afterwards, 24\.19\.0 is put back by itself/)).toBeTruthy();
    await waitFor(() => expect(calls.find((call) => call.url.endsWith("/operations/runtime.node.update/jobs"))?.body).toBe(JSON.stringify({ parameters: { version: "24.24.0" } })));
  });

  it("never draws what could not be checked as up to date, and says which source failed", async () => {
    serve(() => json(report({ rows: [row({ state: "unknown", newest: "24.19.0", security: false, action: null, reason: "nodejs.org could not be read: it answered 503" })], counts: { current: 0, behind: 0, held: 0, unknown: 1 }, sources: [{ id: "node", name: "nodejs.org", about: "Node.js releases", page: "https://nodejs.org", readAt: "2026-12-23T12:00:00.000Z", error: "it answered 503", failedAt: "2026-12-23T14:00:00.000Z" }] })));
    render(<UpdatesPage csrfToken="csrf-token" />);
    const node = await rowOf("Node.js 24");
    expect(within(node).getByText("Could not be checked").closest(".ui-chip")?.getAttribute("data-status")).toBe("unknown");
    expect(within(node).queryByText("Up to date")).toBeNull();
    expect(within(node).getByText("nodejs.org could not be read: it answered 503")).toBeTruthy();
    expect(document.querySelector(".updates-runtimes__sources")?.textContent).toContain("Node.js releases: nodejs.org could not be read 10 minutes ago, because it answered 503.");
  });

  it("offers no second update while a switch is on its way, and says when one was put back", async () => {
    const last = { state: "staged", waiting: true, from: "24.19.0", to: "24.24.0", at: "2026-12-23T14:09:00.000Z", reason: null as string | null, after: null };
    let current: RuntimesReport = report({ switch: last });
    serve(() => json(current));
    const { unmount } = render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("Node.js 24.24.0 is ready")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update Node.js 24" }).hasAttribute("disabled")).toBe(true);
    unmount();
    current = report({ switch: { ...last, state: "rolled-back", waiting: false, reason: "BoxPilot did not answer" } });
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(await screen.findByText("BoxPilot went back to Node.js 24.19.0")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Update Node.js 24" }).hasAttribute("disabled")).toBe(false);
  });

  it("updates a tool within its major, and offers the new major as a choice of its own", async () => {
    const major = { version: "7.1.2", action: { operationId: "runtime.npm.update" as const, parameters: { target: "boxpilot", name: "typescript", version: "7.1.2" } } };
    const calls = serve(() => json(report({ tools: { ...noTools, rows: [tool({ major })], counts: { ...noTools.counts, behind: 1 } } })));
    render(<UpdatesPage csrfToken="csrf-token" />);
    const typescript = await rowOf("typescript");
    expect(within(typescript).getByText("7.1.2 is a new major version")).toBeTruthy();
    expect(within(typescript).getByRole("button", { name: "To 7.1.2: typescript, Node.js 24" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /Runtimes.*2 behind/ })).toBeTruthy();
    fireEvent.click(within(typescript).getByRole("button", { name: "Update: typescript, Node.js 24" }));
    expect(await screen.findByText(/Its install scripts are not run\. If its command stops answering, 6\.0\.2 is put back/)).toBeTruthy();
    await waitFor(() => expect(calls.find((call) => call.url.endsWith("/operations/runtime.npm.update/jobs"))?.body).toBe(JSON.stringify({ parameters: { target: "boxpilot", name: "typescript", version: "6.0.4" } })));
  });

  it("says which tools could not be looked up or read, and what can be added", async () => {
    const tools: ToolsReport = { ...noTools, rows: [tool({ state: "unknown", action: null, newest: null, step: null, reason: "npmjs.com could not be read: it answered 503" })], failed: 1, error: "timed out", unwatched: [{ id: "npm:boxpilot:@home/mine", name: "@home/mine", why: "npmjs.com does not have it" }], offers: [{ id: "composer", kind: "composer", name: "Composer", newest: "2.11.4", action: { operationId: "runtime.composer.install", parameters: { version: "2.11.4" } } }] };
    serve(() => json(report({ tools })));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect(within(await rowOf("typescript")).getByText("Could not be checked")).toBeTruthy();
    expect(screen.getByText("Composer and the pipx tools could not be read")).toBeTruthy();
    expect(screen.getByText(/1 tool could not be looked up/)).toBeTruthy();
    expect(screen.getByText(/@home\/mine \(npmjs\.com does not have it\)/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install Composer" }).getAttribute("data-risk")).toBe("medium");
  });

  it("gives a viewer the facts and no buttons", async () => {
    serve(() => json(report({ tools: { ...noTools, rows: [tool({ remove: { operationId: "runtime.composer.remove", parameters: {} } })] } })));
    render(<UpdatesPage csrfToken="csrf-token" role="viewer" />);
    await rowOf("Node.js 24");
    expect(screen.queryByRole("button", { name: /^(Update|Install|Remove)\b/ })).toBeNull();
    expect(screen.getByText("Node.js 26")).toBeTruthy();
  });

  it("says when the runtimes cannot be read, and Check everything asks for the newest releases", async () => {
    let fail = true;
    const calls = serve(() => (fail ? json({ error: "BoxPilot's admin service is not answering" }, 503) : json(report())));
    render(<UpdatesPage csrfToken="csrf-token" />);
    expect((await screen.findByRole("alert")).textContent).toContain("BoxPilot's admin service is not answering");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Check everything" }));
    await rowOf("Node.js 24");
    expect(calls.some((call) => call.url === "/api/v1/updates/overview?refresh=1")).toBe(true);
  });
});
