import { describe, expect, it, vi } from "vitest";
import { createToolReleases, readComposer, readNpmPackage, readPypiPackage } from "./tool-releases.mjs";

const at = "2026-12-23T14:00:00.000Z";
const typescript = { "dist-tags": { latest: "6.1.0" }, versions: { "5.9.2": { engines: { node: ">=14.17" } }, "5.9.3": { engines: { node: ">=14.17" } }, "5.9.4": { deprecated: "broken" }, "6.0.0-rc": {}, "6.1.0": { engines: { node: ">=20" } }, "7.0.0": {} } };
const composer = { stable: [{ version: "2.2.34", "min-php": 50300, lts: true }, { version: "2.11.4", "min-php": 70205, lts: false }] };
const store = (value = {}) => { const settings = { toolReleases: value }; return { settings, getSetting: (key, fallback) => settings[key] ?? fallback, setSetting: (key, next) => { settings[key] = next; } }; };
const json = (body, init = {}) => new Response(JSON.stringify(body), init);

describe("the tools' release sources", () => {
  it("keeps the newest of each major line, without deprecated, unfinished or not yet recommended ones", () => {
    expect(readNpmPackage(typescript)).toEqual({ latest: "6.1.0", node: ">=20", lines: { 5: { version: "5.9.3", node: ">=14.17" }, 6: { version: "6.1.0", node: ">=20" } } });
    expect(readPypiPackage({ info: { version: "2026.12.12", requires_python: ">=3.11", yanked: false } })).toEqual({ latest: "2026.12.12", python: ">=3.11" });
    expect(readComposer(composer)).toEqual({ latest: "2.11.4", php: "7.2.5" });
    for (const [read, body] of [[readNpmPackage, {}], [readPypiPackage, { info: {} }], [readPypiPackage, { info: { version: "1.0", yanked: true } }], [readComposer, { stable: [] }]]) expect(() => read(body)).toThrow();
  });

  it("asks each registry for one name at a time, and only for names it could have", async () => {
    const asked = [];
    const releases = createToolReleases({ store: store(), now: () => new Date(at), fetchImpl: vi.fn(async (url) => { asked.push(String(url)); return String(url).includes("composer") ? json(composer) : String(url).includes("pypi") ? json({ info: { version: "6.1", requires_python: null } }) : json(typescript); }) });
    const read = await releases.refresh(["composer", "npm:@angular/cli", "npm:typescript", "npm:typescript", "pypi:cowsay", "npm:../../etc/passwd", "pypi:a/b", "other"]);
    expect(asked.sort()).toEqual(["https://getcomposer.org/versions", "https://pypi.org/pypi/cowsay/json", "https://registry.npmjs.org/@angular%2fcli", "https://registry.npmjs.org/typescript"]);
    expect(Object.keys(read).sort()).toEqual(["composer", "npm:@angular/cli", "npm:typescript", "pypi:cowsay"]);
    expect(read["pypi:cowsay"]).toMatchObject({ value: { latest: "6.1" }, readAt: at, error: null });
  });

  it("keeps the last good answer when a registry fails, says one it does not have, and forgets what is gone", async () => {
    const kept = store({ "npm:typescript": { value: { latest: "6.1.0", node: null, lines: {} }, readAt: "2026-12-23T13:00:00.000Z", error: null, etag: '"a"' }, "npm:gone": { value: { latest: "1.0.0" }, readAt: at, error: null } });
    const releases = createToolReleases({ store: kept, now: () => new Date(at), fetchImpl: async (url) => (String(url).endsWith("mine") ? json({}, { status: 404 }) : json({}, { status: 503 })) });
    const read = await releases.refresh(["npm:typescript", "npm:mine"]);
    expect(read["npm:typescript"]).toMatchObject({ value: { latest: "6.1.0" }, readAt: "2026-12-23T13:00:00.000Z", error: "it answered 503", failedAt: at });
    expect(read["npm:mine"]).toMatchObject({ value: null, missing: true });
    expect(releases.current()).not.toHaveProperty("npm:gone");
  });

  it("sends the etag back, and dates an answer that says nothing changed", async () => {
    const kept = store({ "npm:typescript": { value: { latest: "6.1.0" }, readAt: "2026-12-23T13:00:00.000Z", error: null, etag: '"a"' } });
    const fetchImpl = vi.fn(async () => new Response(null, { status: 304 }));
    await createToolReleases({ store: kept, now: () => new Date(at), fetchImpl }).refresh(["npm:typescript"]);
    expect(/** @type {any} */ (fetchImpl.mock.calls[0])[1].headers["If-None-Match"]).toBe('"a"');
    expect(kept.settings.toolReleases["npm:typescript"]).toMatchObject({ value: { latest: "6.1.0" }, readAt: at, error: null });
  });

  it("dates each release from the first read that had it, and drops the date with the release", async () => {
    const first = "2026-12-20T14:00:00.000Z";
    const kept = store({ "npm:typescript": { value: { latest: "6.0.9" }, readAt: first, error: null, seen: { "6.0.9": first, "5.9.3": first } } });
    const releases = createToolReleases({ store: kept, now: () => new Date(at), fetchImpl: async () => json(typescript) });
    await releases.refresh(["npm:typescript"]);
    expect(kept.settings.toolReleases["npm:typescript"].seen).toEqual({ "5.9.3": first, "6.1.0": at });
    // A registry that fails leaves the dates alone.
    await createToolReleases({ store: kept, now: () => new Date("2026-12-24T14:00:00.000Z"), fetchImpl: async () => json({}, { status: 503 }) }).refresh(["npm:typescript"]);
    expect(kept.settings.toolReleases["npm:typescript"].seen).toEqual({ "5.9.3": first, "6.1.0": at });
  });
});
