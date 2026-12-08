import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appsForYou, type AppFact } from "../../home/facts";
import AppAccessPanel, { ruleWords } from "./AppAccessPanel";

const people = [{ id: "o-1", username: "alex", role: "owner" }, { id: "p-sam", username: "sam", role: "viewer" }, { id: "p-kim", username: "kim", role: "operator" }, { id: "p-old", username: "old", role: "disabled" }];
const clients = [{ id: "jellyfin-abc", name: "Jellyfin" }];
const catalog = { applications: [
  { manifest: { id: "jellyfin", name: "Jellyfin" }, live: { installed: true } },
  { manifest: { id: "pihole", name: "Pi-hole" }, live: { installed: true } },
  { manifest: { id: "immich", name: "Immich" }, live: null },
] };

type Call = { url: string; init: RequestInit };
function server(rules: Record<string, unknown>, put: (body: Record<string, unknown>) => { status: number; body: unknown } = (body) => ({ status: 200, body: { rules: { [String(body.appId)]: { people: body.people, clients: body.clients } } } })) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const answer = url.startsWith("/api/v1/catalog") ? { status: 200, body: catalog }
      : init.method === "PUT" ? put(JSON.parse(String(init.body)))
        : { status: 200, body: { rules, people, clients } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "Content-Type": "application/json" } });
  }));
  return calls;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Settings → People → Who uses which app (M63)", () => {
  it("lists each installed app with its rule in words", async () => {
    server({ jellyfin: { people: ["p-sam"], clients: ["jellyfin-abc"] } });
    render(<AppAccessPanel csrfToken="csrf" />);
    const list = await screen.findByRole("list", { name: "Apps and who uses them" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getByText("Owners and sam · signs in through Jellyfin")).toBeTruthy();
    expect(within(list).getByText("Everyone")).toBeTruthy();
  });

  it("gives an app to chosen people and ties its sign-in client, offering neither owners nor disabled accounts", async () => {
    const calls = server({});
    render(<AppAccessPanel csrfToken="csrf" />);
    fireEvent.click(await screen.findByRole("button", { name: "Change who uses Pi-hole" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Who uses Pi-hole" })).getByRole("radio", { name: "Chosen people" }));
    expect(screen.queryByRole("checkbox", { name: /alex/ })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /old/ })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: /kim/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Jellyfin" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved who uses Pi-hole.")).toBeTruthy();
    const put = calls.find((call) => call.init.method === "PUT")!;
    expect(JSON.parse(String(put.init.body))).toEqual({ appId: "pihole", people: ["p-kim"], clients: ["jellyfin-abc"] });
    expect((put.init.headers as Record<string, string>)["X-BoxPilot-CSRF"]).toBe("csrf");
    expect(screen.getByText("Owners and kim · signs in through Jellyfin")).toBeTruthy();
  });

  it("gives an app back to everyone, and says what the server refused", async () => {
    server({ jellyfin: { people: [], clients: [] } }, () => ({ status: 400, body: { error: "One of the chosen people has no account here." } }));
    render(<AppAccessPanel csrfToken="csrf" />);
    expect(await screen.findByText("Owners only")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Change who uses Jellyfin" }));
    fireEvent.click(within(screen.getByRole("radiogroup", { name: "Who uses Jellyfin" })).getByRole("radio", { name: "Everyone" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("One of the chosen people has no account here.")).toBeTruthy();
  });

  it("says when nothing is installed", async () => {
    server({});
    vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(JSON.stringify(url.startsWith("/api/v1/catalog") ? { applications: [] } : { rules: {}, people, clients }), { status: 200 })));
    render(<AppAccessPanel csrfToken="csrf" />);
    await waitFor(() => expect(screen.getByText("No apps installed yet")).toBeTruthy());
  });
});

describe("the rule in words, and a person's own apps on Home", () => {
  it("says everyone, owners only, or the owners and who else", () => {
    expect(ruleWords(undefined, people)).toBe("Everyone");
    expect(ruleWords({ people: null, clients: ["x"] }, people)).toBe("Everyone");
    expect(ruleWords({ people: [], clients: [] }, people)).toBe("Owners only");
    expect(ruleWords({ people: ["p-sam", "p-gone"], clients: [] }, people)).toBe("Owners and sam");
  });

  it("keeps an app the rule gives someone else off this person's Home, and an app the server says nothing about on it", () => {
    const app = (id: string, forYou?: boolean) => ({ id, name: id, ...(forYou === undefined ? {} : { forYou }) }) as unknown as AppFact;
    expect(appsForYou([app("mine", true), app("theirs", false), app("older-server")]).map((entry) => entry.id)).toEqual(["mine", "older-server"]);
    expect(appsForYou(undefined)).toEqual([]);
  });
});
