import { describe, expect, it, vi } from "vitest";
import { registry } from "./index.mjs";

const staged = { version: "24.24.0", from: "24.19.0", folder: "/opt/node-v24.24.0", node: "/opt/node-v24.19.0/bin/node", sha256: "a".repeat(64), carried: [] };

describe("runtime operations", () => {
  it("anyone signed in may read the runtimes; changing one takes an approval", () => {
    expect(registry.get("runtimes.inspect")).toMatchObject({ readOnly: true, risk: "low" });
    expect(registry.get("runtimes.inspect").minimumRole ?? null).toBeNull();
    // The tools name what is in people's homes.
    expect(registry.get("runtimes.tools.inspect")).toMatchObject({ readOnly: true, minimumRole: "operator" });
    for (const id of ["runtime.node.update", "runtime.node.install", "runtime.node.remove", "runtime.npm.update", "runtime.composer.install", "runtime.composer.remove", "runtime.pipx.update"]) expect(registry.get(id)).toMatchObject({ risk: "medium", readOnly: false });
    expect(registry.get("runtime.node.update").restartsService).toBe("drained");
  });

  it("takes a release number or a line, and nothing else", () => {
    const problem = (id, parameters) => registry.validate(id, parameters);
    expect(problem("runtime.node.update", { version: "24.24.0" })).toBeNull();
    expect(problem("runtime.node.install", { version: "26.15.1" })).toBeNull();
    expect(problem("runtime.node.remove", { line: 26 })).toBeNull();
    for (const version of ["latest", "24", "v24.24.0", "24.24.0/../../etc", "27.0.0-alpha.1"]) expect(problem("runtime.node.update", { version })).toBeTruthy();
    for (const line of [0, 2.5, -1]) expect(problem("runtime.node.remove", { line })).toBeTruthy();
  });

  it("takes a tool by its registry name and a plain version", async () => {
    const problem = (id, parameters) => registry.validate(id, parameters);
    expect(problem("runtime.npm.update", { target: "boxpilot", name: "@angular/cli", version: "22.3.2" })).toBeNull();
    expect(problem("runtime.npm.update", { target: "26", name: "typescript", version: "5.9.3" })).toBeNull();
    for (const parameters of [{ target: "/opt", name: "typescript", version: "5.9.3" }, { target: "26", name: "../x", version: "5.9.3" }, { target: "26", name: "file:x", version: "5.9.3" }, { target: "26", name: "typescript", version: "next" }]) expect(problem("runtime.npm.update", parameters)).toBeTruthy();
    expect(problem("runtime.pipx.update", { name: "yt-dlp", version: "2026.12.12" })).toBeNull();
    for (const parameters of [{ name: "--help", version: "1" }, { owner: "alex;id", name: "yt-dlp", version: "1" }, { name: "yt-dlp", version: "git+https://x" }]) expect(problem("runtime.pipx.update", parameters)).toBeTruthy();
    expect(problem("runtime.composer.install", { version: "2.11.4" })).toBeNull();
    const runUnit = { runTask: vi.fn(async () => ({})) };
    await registry.get("runtime.pipx.update").run({ name: "yt-dlp", version: "2026.12.12" }, { runUnit });
    await registry.get("runtime.composer.remove").run({}, { runUnit });
    expect(runUnit.runTask.mock.calls.map(([id, parameters]) => [id, parameters])).toEqual([["runtime.pipx.update", { owner: "", name: "yt-dlp", version: "2026.12.12" }], ["runtime.composer.remove", {}]]);
  });

  it("hands the switch to the idle restart, run by the Node that is being left", async () => {
    const runUnit = { runTask: vi.fn(async () => staged) };
    const selfRestart = { request: vi.fn(() => true) };
    expect(await registry.get("runtime.node.update").run({ version: "24.24.0" }, { runUnit, selfRestart, jobLog: { path: "/run/x.log" }, progress: vi.fn() })).toMatchObject({ version: "24.24.0", switchScheduled: true });
    expect(runUnit.runTask).toHaveBeenCalledWith("runtime.node.stage", { version: "24.24.0" }, expect.objectContaining({ logPath: "/run/x.log" }));
    const [units, options] = selfRestart.request.mock.calls[0];
    expect(units).toEqual(["boxpilot-helper.service", "boxpilot.service"]);
    expect(options.command).toEqual(["/opt/node-v24.19.0/bin/node", expect.stringMatching(/scripts[/\\]boxpilot-node-switch\.mjs$/)]);
  });

  it("fails, rather than claiming an update, when the switch cannot be arranged", async () => {
    const runUnit = { runTask: async () => staged };
    await expect(registry.get("runtime.node.update").run({ version: "24.24.0" }, { runUnit, selfRestart: { request: () => false } })).rejects.toThrow(/BoxPilot still runs on 24\.19\.0/);
    await expect(registry.get("runtime.node.update").run({ version: "24.24.0" }, { runUnit })).rejects.toThrow(/could not be arranged/);
  });
});
