import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadFlowLibrary } from "./flow-library.mjs";

const directories = [];
afterEach(async () => { for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });
async function libraryWith(files) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "boxpilot-lib-"));
  directories.push(directory);
  for (const [name, body] of Object.entries(files)) await writeFile(path.join(directory, name), body);
  return directory;
}

describe("the flow library", () => {
  it("loads valid entries and validates steps against the real registry", async () => {
    const directory = await libraryWith({
      "update-night.yaml": "name: Update night\ndescription: Snapshot then upgrade.\nsteps:\n  - operationId: host.snapshot.create\n    parameters: {}\n  - operationId: apt.upgrade\n    parameters: {}\n    retry: 1\n",
    });
    const { library, problems } = await loadFlowLibrary({ directory });
    expect(problems).toEqual([]);
    expect(library).toHaveLength(1);
    expect(library[0]).toMatchObject({ slug: "update-night", name: "Update night" });
    expect(library[0].steps[1]).toMatchObject({ operationId: "apt.upgrade", retry: 1 });
  });

  it("reports an entry that names a high-risk or unknown operation instead of shipping it", async () => {
    const directory = await libraryWith({
      "danger.yaml": "name: Danger\nsteps:\n  - operationId: storage.format\n    parameters: { device: /dev/sdb, filesystem: ext4, label: d, confirm: sdb }\n",
      "ghost.yaml": "name: Ghost\nsteps:\n  - operationId: no.such.op\n    parameters: {}\n",
    });
    const { library, problems } = await loadFlowLibrary({ directory });
    expect(library).toEqual([]);
    expect(problems.find((problem) => problem.file === "danger.yaml").errors[0]).toMatch(/high risk/);
    expect(problems.find((problem) => problem.file === "ghost.yaml").errors[0]).toMatch(/not a registered operation/);
  });

  it("reports an entry that would ship a secret, top-level or an app's own", async () => {
    // Adding a shelf entry stores it as a flow, so a shipped secret would land in every database.
    const directory = await libraryWith({
      "token.yaml": "name: Token\nsteps:\n  - operationId: credentials.set\n    parameters: { name: ntfy, value: tok_shipped }\n",
      "app-token.yaml": "name: App token\nsteps:\n  - operationId: app.reconfigure\n    parameters: { id: cloudflared, values: { env: { TUNNEL_TOKEN: eyJ-shipped } } }\n",
    });
    const { library, problems } = await loadFlowLibrary({ directory });
    expect(library).toEqual([]);
    expect(problems.map((problem) => problem.errors[0])).toEqual([expect.stringMatching(/needs a password or key/), expect.stringMatching(/needs a password or key/)]);
  });

  it("treats a missing directory as an empty library, not an error", async () => {
    const { library, problems } = await loadFlowLibrary({ directory: "/no/such/library/dir" });
    expect(library).toEqual([]);
    expect(problems).toEqual([]);
  });

  it("takes a condition to react to from the list and nothing else (M64)", async () => {
    const step = "steps:\n  - operationId: docker.prune\n    parameters: {}\n";
    const directory = await libraryWith({
      "full.yaml": `name: Full\nreactsTo: storage.root.full\n${step}`,
      "loop.yaml": `name: Loop\nreactsTo: flow.failed\n${step}`,
      "odd.yaml": `name: Odd\nreactsTo: [storage.root.full]\n${step}`,
    });
    const { library, problems } = await loadFlowLibrary({ directory });
    expect(library.map((entry) => [entry.slug, entry.reactsTo])).toEqual([["full", "storage.root.full"]]);
    expect(problems.map((problem) => problem.file).sort()).toEqual(["loop.yaml", "odd.yaml"]);
  });

  it("the shipped library loads clean against the live registry", async () => {
    const { library, problems } = await loadFlowLibrary();
    expect(problems).toEqual([]);
    expect(library.map((entry) => entry.slug)).toContain("update-night");
    // M64's six, three of them armed for the condition they answer.
    expect(library.filter((entry) => entry.reactsTo).map((entry) => [entry.slug, entry.reactsTo])).toEqual([
      ["catch-up-backups", "schedule.overdue"], ["copy-when-a-disk-ails", "storage.smart"], ["free-space-when-full", "storage.root.full"],
    ]);
    expect(library).toHaveLength(9);
  });
});
