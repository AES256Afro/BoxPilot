import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { onWindows } from "../test/platform.mjs";
import { ecosystemsOf } from "../packages/audit/src/github/updates.mjs";
import { repositorySetup, setupScript } from "./repository-setup.mjs";

const repository = (more = {}) => ({ name: "example-org/web-shop", url: "https://github.com/example-org/web-shop", defaultBranch: "main", lists: [{ ecosystem: "npm", directories: ["/", "/site"] }, { ecosystem: "github-actions", directories: ["/"] }], config: null, alerts: { count: 0, off: false }, merge: { allowed: false, checks: ["test"], methods: ["merge", "squash"], workflow: null }, ...more });

describe("what a repository still needs", () => {
  it("is a whole dependabot.yml where there is none, on GitHub's page for a new file", () => {
    const { look } = repositorySetup(repository());
    expect(YAML.parse(look.text)).toEqual({ version: 2, updates: [
      { "package-ecosystem": "npm", directories: ["/", "/site"], schedule: { interval: "daily" }, groups: { patches: { "update-types": ["patch"] } } },
      { "package-ecosystem": "github-actions", directories: ["/"], schedule: { interval: "daily" }, groups: { patches: { "update-types": ["patch"] } } },
    ] });
    const page = new URL(look.page);
    expect(page.origin + page.pathname).toBe("https://github.com/example-org/web-shop/new/main");
    expect(Object.fromEntries(page.searchParams)).toEqual({ filename: ".github/dependabot.yml", value: look.text });
    // What BoxPilot writes, it reads back as covered.
    expect(ecosystemsOf(look.text)).toEqual(["npm", "github-actions"]);
  });

  it("is only the missing part where there is a file already, and nothing where it covers all", () => {
    const partial = repositorySetup(repository({ config: { path: ".github/dependabot.yaml", ecosystems: ["npm"] } })).look;
    expect(partial).toMatchObject({ done: false, whole: false, adds: ["github-actions"], page: "https://github.com/example-org/web-shop/edit/main/.github/dependabot.yaml" });
    expect(YAML.parse(`version: 2\nupdates:\n${partial.text}`).updates.map((entry) => entry["package-ecosystem"])).toEqual(["github-actions"]);
    expect(repositorySetup(repository({ config: { path: ".github/dependabot.yml", ecosystems: ["npm", "github-actions"] } })).look).toEqual({ done: true, path: ".github/dependabot.yml" });
  });

  it("merges only Dependabot's patches, with a way the repository allows, and says which steps are done", () => {
    const { merge } = repositorySetup(repository({ merge: { allowed: true, checks: [], methods: ["squash"], workflow: null } }));
    const workflow = YAML.parse(merge.workflow.text);
    expect(workflow.jobs.merge.if).toBe("github.event.pull_request.user.login == 'dependabot[bot]'");
    expect(workflow.jobs.merge.steps[0].uses).toMatch(/^dependabot\/fetch-metadata@[0-9a-f]{40}$/);
    expect(workflow.jobs.merge.steps[1]).toMatchObject({ if: "steps.update.outputs.update-type == 'version-update:semver-patch'", run: 'gh pr merge --auto --squash "$PR_URL"', env: { GH_TOKEN: "${{ github.token }}" } });
    expect(merge).toMatchObject({ checks: { done: false }, allowed: { done: true }, workflow: { done: false } });
    expect(repositorySetup(repository({ alerts: null, merge: { allowed: null, checks: null, methods: [], workflow: null } }))).toMatchObject({ alerts: { done: null }, merge: { checks: { done: null }, allowed: { done: null } } });
  });
});

// sh and an executable file named gh.
describe.skipIf(onWindows)("the script for many repositories", () => {
  it("opens one pull request in each that has no file, and never writes to the default branch", async () => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "boxpilot-setup-"));
    try {
      const calls = path.join(folder, "calls");
      await writeFile(path.join(folder, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase "$*" in\n  *ref=main*web-has-one*|*web-has-one*ref=main*) exit 0 ;;\n  *"?ref="*) exit 1 ;;\n  *git/ref/heads/*) echo abc123 ;;\n  *it-fails/git/refs*) exit 1 ;;\nesac\n`, { mode: 0o755 });
      const script = setupScript([repository(), repository({ name: "example-org/web-has-one" }), repository({ name: "example-org/it-fails" }), repository({ name: "example-org/covered", config: { path: ".github/dependabot.yml", ecosystems: ["npm", "github-actions"] } })]);
      const ran = spawnSync("/bin/sh", ["-s"], { input: script, encoding: "utf8", env: { PATH: `${folder}:/usr/bin:/bin` } });
      expect(ran.stderr).toBe("");
      expect(ran.stdout).toBe("example-org/web-has-one: has one already\nexample-org/it-fails: not done\n");
      const said = (await readFile(calls, "utf8")).split("\n");
      expect(said.filter((line) => line.startsWith("pr create"))).toEqual([expect.stringContaining("--repo example-org/web-shop --base main --head add-dependabot")]);
      const put = said.filter((line) => line.includes("-X PUT"));
      expect(put).toHaveLength(1);
      expect(put[0]).toContain("branch=add-dependabot");
      expect(Buffer.from(/content=(\S+)/.exec(put[0])[1], "base64").toString()).toBe(repositorySetup(repository()).look.text);
      expect(script).not.toContain("example-org/covered");
    } finally { await rm(folder, { recursive: true, force: true }); }
  });
});
