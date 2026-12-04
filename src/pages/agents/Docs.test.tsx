import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerDocs } from "./api";

const mocked = vi.hoisted(() => ({ docs: null as ServerDocs | null }));
vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return { ...actual, agentsApi: { ...actual.agentsApi, docs: vi.fn(async () => mocked.docs) } };
});

import { Docs } from "./Docs";

afterEach(() => { cleanup(); mocked.docs = null; });

const now = Date.parse("2026-12-03T10:00:00Z");
const page = (title: string, extra: Partial<ServerDocs["pages"][number]> = {}) => ({
  id: title.toLowerCase(), agentId: "w", agentName: "Documentation Writer", title, body: `About ${title.toLowerCase()}.`,
  updatedAt: "2026-12-01T10:00:00Z", freshUntil: null, stale: false, tools: ["apps.list"], editedBy: null, ...extra,
});

describe("the Server docs tab", () => {
  it("puts the overview first, says where each page came from, and offers the download", async () => {
    mocked.docs = { pages: [page("Network"), page("Overview"), page("Restore", { stale: true, editedBy: "owner" })], held: 0 };
    render(<Docs now={now} tools={[{ id: "apps.list", title: "Apps" } as never]} />);
    const titles = await screen.findAllByRole("heading", { level: 3 });
    expect(titles.map((title) => title.textContent)).toEqual(["Overview", "Network", "Restore"]);
    expect(screen.getAllByText(/Written .* from Apps/)).toHaveLength(3);
    expect(screen.getByText(/edited by the owner/)).toBeTruthy();
    expect(screen.getByText("may be out of date")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Download Documentation Writer's pages as Markdown/ })).toBeTruthy();
  });

  it("says how to get pages when there are none, and that held ones wait for the owner", async () => {
    mocked.docs = { pages: [], held: 2 };
    render(<Docs now={now} tools={null} />);
    expect(await screen.findByText("No pages yet")).toBeTruthy();
    expect(screen.getByText(/2 pages wait for the owner/)).toBeTruthy();
  });
});
