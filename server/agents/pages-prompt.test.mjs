/**
 * The pages an agent anyone may ask is told about are the menu's own (audit 2026-12-03 U2.2): a
 * page renamed or added in the navigation fails here until the paragraph names it too.
 */
import { describe, expect, it } from "vitest";
import { navItems } from "../../src/data.ts";
import { pagesParagraph, systemMessage } from "./prompt.mjs";
import { templateById } from "./templates.mjs";

// The sidebar's shorter word, where the page goes by one (src/shell/ShellSidebar.tsx).
const menuWord = { hosted: "Domains", virtualization: "VMs", updates: "Updates" };

describe("the pages paragraph", () => {
  it("names every page in the menu by the word the menu shows", () => {
    for (const item of navItems) expect(pagesParagraph, item.id).toContain(menuWord[item.id] ?? item.label);
  });

  it("is in the prompt of an agent viewers may ask, and not of one only staff may", () => {
    const spec = (id) => templateById(id).spec;
    expect(systemMessage(spec("it-support"))).toContain(pagesParagraph);
    expect(systemMessage(spec("server-keeper"))).not.toContain(pagesParagraph);
  });
});
