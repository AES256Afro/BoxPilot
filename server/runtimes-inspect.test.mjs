import { utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeNodeServer } from "../test/fake-node.mjs";
import { onWindows } from "../test/platform.mjs";
import { inspectRuntimes, interpreterLines, parseAptPolicy, upstreamVersion } from "./runtimes-inspect.mjs";

const servers = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((made) => made.remove())); });
const policy = "php-cli:\n  Installed: 2:8.5+99ubuntu1\n  Candidate: 2:8.5+99ubuntu1\n  Version table:\n *** 2:8.5+99ubuntu1 500\nphp8.5-cli:\n  Installed: 8.5.4-0ubuntu1.8\n  Candidate: 8.5.4-0ubuntu1.9\nnodejs:\n  Installed: (none)\n  Candidate: 22.22.1+dfsg-1ubuntu1\n";

async function read({ answers = {}, ...options } = {}) {
  const made = await fakeNodeServer({ globals: { pnpm: { version: "11.2.0" } } });
  servers.push(made);
  const lists = path.join(made.directory, "lists");
  await writeFile(lists, "");
  await utimes(lists, new Date("2026-12-23T06:00:00.000Z"), new Date("2026-12-23T06:00:00.000Z"));
  const said = {
    list: { ok: true, code: 0, stdout: "php-cli\tinstall ok installed\t2:8.5+99ubuntu1\nphp8.5-cli\tinstall ok installed\t8.5.4-0ubuntu1.8\nphp8.4-cli\tdeinstall ok config-files\t8.4.1\npython3\tinstall ok installed\t3.14.3-0ubuntu2\npython3.14\tinstall ok installed\t3.14.4-1ubuntu0.2\npython3-apt\tinstall ok installed\t3.0.0\n", stderr: "" },
    sources: { ok: true, code: 0, stdout: "php8.5-cli\tphp8.5\nphp8.5-common\tphp8.5\nopenssl\topenssl\n", stderr: "" },
    upgradable: { ok: true, code: 0, stdout: "Listing...\nopenssl/resolute-security 3.5.6 amd64 [upgradable from: 3.5.5]\nphp8.5-cli/resolute-security 8.5.4-0ubuntu1.9 amd64 [upgradable from: 8.5.4-0ubuntu1.8]\nphp8.5-common/resolute-security 8.5.4-0ubuntu1.9 amd64 [upgradable from: 8.5.4-0ubuntu1.8]\n", stderr: "" },
    policy: { ok: true, code: 0, stdout: policy, stderr: "" }, ...answers,
  };
  const run = async (binary, args) => {
    if (binary.endsWith("/apt")) return said.upgradable;
    if (binary.endsWith("/apt-cache")) return said.policy;
    if (binary.endsWith("/dpkg-query")) return args[2].includes("source:Package") ? said.sources : said.list;
    return { ok: true, code: 0, stdout: "v22.22.1\n", stderr: "" };
  };
  return inspectRuntimes({ run, root: made.root, linkDirectory: made.linkDirectory, switchFile: made.switchFile, listsStamps: [path.join(made.directory, "no-stamp"), lists], ...options });
}

describe("Ubuntu's own words about the interpreters", () => {
  it("reads versions out of apt and dpkg", () => {
    expect(parseAptPolicy(policy)).toEqual({ "php-cli": { installed: "2:8.5+99ubuntu1", candidate: "2:8.5+99ubuntu1" }, "php8.5-cli": { installed: "8.5.4-0ubuntu1.8", candidate: "8.5.4-0ubuntu1.9" }, nodejs: { installed: null, candidate: "22.22.1+dfsg-1ubuntu1" } });
    expect(upstreamVersion("2:8.5.4-0ubuntu1.9")).toBe("8.5.4");
    expect(upstreamVersion(null)).toBeNull();
    expect(interpreterLines({ "python3.9": "3.9.1", "python3.14": "3.14.4", python3: "3.14.3" }, /^python(3\.\d+)$/).map((entry) => entry.line)).toEqual(["3.14", "3.9"]);
  });
});

// The Node folders are real links: a POSIX filesystem.
describe.skipIf(onWindows)("reading the runtimes on a server", () => {
  it("lists each with what an update of it would install", async () => {
    const result = await read();
    expect(result.node.boxpilot).toMatchObject({ version: "24.19.0", line: 24, npm: "11.17.0", globals: [{ name: "pnpm", version: "11.2.0" }] });
    expect(result.php).toMatchObject({ offered: "8.5", lines: [{ line: "8.5", version: "8.5.4-0ubuntu1.8", candidate: "8.5.4-0ubuntu1.9", updates: ["php8.5-cli", "php8.5-common"], security: true }] });
    // php8.4 was removed and left its settings; python3 and python3-apt are not interpreters.
    expect(result.python.lines.map((entry) => entry.package)).toEqual(["python3.14"]);
    expect(result.python.lines[0].updates).toEqual([]);
    expect(result.ubuntuNode).toBeNull();
    expect(result.problems).toEqual([]);
    // Dated by the lists' folder where Ubuntu's stamp is missing.
    expect(result.listsReadAt).toBe("2026-12-23T06:00:00.000Z");
    expect((await read({ listsStamps: ["/no/such/stamp"] })).listsReadAt).toBeNull();
  });

  it("names every waiting package, and Docker's as one", async () => {
    const plain = await read();
    expect(plain.packages).toEqual([{ name: "openssl", version: "3.5.6", security: true }, { name: "php8.5-cli", version: "8.5.4-0ubuntu1.9", security: true }, { name: "php8.5-common", version: "8.5.4-0ubuntu1.9", security: true }]);
    expect(plain.docker).toBeNull();
    const result = await read({ answers: {
      list: { ok: true, code: 0, stdout: "docker-ce\tinstall ok installed\t5:29.1.3-1~ubuntu.26.04~resolute\n", stderr: "" },
      upgradable: { ok: true, code: 0, stdout: "Listing...\ncontainerd.io/resolute 2.2.1-1 amd64 [upgradable from: 2.2.0-1]\nopenssl/resolute-updates 3.5.6 amd64 [upgradable from: 3.5.5]\n", stderr: "" },
      policy: { ok: true, code: 0, stdout: "docker-ce:\n  Installed: 5:29.1.3-1~ubuntu.26.04~resolute\n  Candidate: 5:29.1.3-1~ubuntu.26.04~resolute\n", stderr: "" },
    } });
    expect(result.docker).toEqual({ package: "docker-ce", version: "5:29.1.3-1~ubuntu.26.04~resolute", upstream: "29.1.3", candidate: "5:29.1.3-1~ubuntu.26.04~resolute", updates: ["containerd.io"], security: false });
  });

  it("does not take a question that failed for \"not installed\"", async () => {
    const failed = { ok: false, code: 2, stdout: "", stderr: "dpkg-query: error: failed to open package info file" };
    expect((await read({ answers: { list: failed } })).problems).toEqual([{ source: "dpkg", message: expect.any(String) }]);
    expect((await read({ answers: { upgradable: failed } })).problems).toEqual([{ source: "apt", message: expect.any(String) }]);
    // Nothing matching a pattern is an answer: dpkg-query exits 1 and says so.
    expect((await read({ answers: { list: { ok: false, code: 1, stdout: "", stderr: "dpkg-query: no packages found matching php*-cli" } } })).problems).toEqual([]);
  });

  it("says whether a staged switch is still waited for", async () => {
    const made = await fakeNodeServer();
    servers.push(made);
    await writeFile(made.switchFile, JSON.stringify({ state: "staged", from: {}, to: {} }));
    const waiting = { status: () => ({ waiting: { units: ["boxpilot.service"] }, restarting: false }) };
    expect((await read({ switchFile: made.switchFile, selfRestart: waiting })).node.switch.waiting).toBe(true);
    expect((await read({ switchFile: made.switchFile })).node.switch.waiting).toBe(false);
  });
});
