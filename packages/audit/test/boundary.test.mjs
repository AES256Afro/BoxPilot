import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The command line runs this package on machines with no BoxPilot: it may import Node's own modules
// and its own files, nothing else, and it has no dependencies to install.
const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

async function filesUnder(folder) {
  const entries = await readdir(folder, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => (entry.isDirectory() ? filesUnder(path.join(folder, entry.name)) : [path.join(folder, entry.name)])));
  return nested.flat().filter((file) => file.endsWith(".mjs"));
}

describe("the audit package's boundary", () => {
  it("imports only Node's modules and its own files", async () => {
    const outside = [];
    for (const file of await filesUnder(src)) {
      const text = await readFile(file, "utf8");
      for (const [, specifier] of text.matchAll(/(?:^|\n)\s*(?:import|export)[^"'\n]*?from\s+["']([^"']+)["']/g)) {
        const own = specifier.startsWith("./") || specifier.startsWith("../");
        if (own && !path.resolve(path.dirname(file), specifier).startsWith(src)) outside.push(`${path.basename(file)}: ${specifier}`);
        if (!own && !specifier.startsWith("node:")) outside.push(`${path.basename(file)}: ${specifier}`);
      }
      for (const [, specifier] of text.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)) if (!specifier.startsWith("node:") && !specifier.startsWith("./")) outside.push(`${path.basename(file)}: ${specifier}`);
    }
    expect(outside).toEqual([]);
    const manifest = JSON.parse(await readFile(path.join(src, "..", "package.json"), "utf8"));
    expect(manifest.dependencies ?? {}).toEqual({});
  });
});
