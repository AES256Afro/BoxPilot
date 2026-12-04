import { describe, expect, it } from "vitest";
import { LOOK_IDS, TEXT_SIZES } from "./looks";

/*
 * The looks' stylesheets (M41) stay inside their look: a skin (src/looks/<id>/skin.css) only ever
 * applies under :root[data-look="<id>"], and a look's Home styles (any other sheet in its folder)
 * only its own classes, .<id>-…, so no look restyles another and none leaks into the default.
 * The shared sheet (looks.css) keys everything to an attribute on the root element.
 */

const sheets = import.meta.glob<string>("./**/*.css", { query: "?raw", import: "default", eager: true });
const sources = import.meta.glob<string>("./**/*.{ts,tsx}", { query: "?raw", import: "default", eager: true });
const everySheet = import.meta.glob<string>("/src/**/*.css", { query: "?raw", import: "default", eager: true });
const everyComponent = import.meta.glob<string>("/src/**/*.tsx", { query: "?raw", import: "default", eager: true });

/** The selectors of every rule, into @media, @supports and @container, comments removed. */
function selectors(css: string): string[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: string[] = [];
  const walk = (source: string) => {
    let at = 0;
    while (at < source.length) {
      const open = source.indexOf("{", at);
      if (open < 0) break;
      let depth = 1;
      let close = open + 1;
      for (; close < source.length && depth; close += 1) {
        if (source[close] === "{") depth += 1;
        else if (source[close] === "}") depth -= 1;
      }
      const prelude = source.slice(at, open).trim();
      if (/^@(media|supports|container)/.test(prelude)) walk(source.slice(open + 1, close - 1));
      else if (!prelude.startsWith("@")) found.push(...splitSelectors(prelude));
      at = close;
    }
  };
  walk(text);
  return found;
}

/** Every rule's selectors and declarations, into @media, @supports and @container, comments removed. */
function rules(css: string): { selectors: string[]; body: string }[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: { selectors: string[]; body: string }[] = [];
  const walk = (source: string) => {
    let at = 0;
    while (at < source.length) {
      const open = source.indexOf("{", at);
      if (open < 0) break;
      let depth = 1;
      let close = open + 1;
      for (; close < source.length && depth; close += 1) {
        if (source[close] === "{") depth += 1;
        else if (source[close] === "}") depth -= 1;
      }
      const prelude = source.slice(at, open).trim();
      if (/^@(media|supports|container)/.test(prelude)) walk(source.slice(open + 1, close - 1));
      else if (!prelude.startsWith("@")) found.push({ selectors: splitSelectors(prelude), body: source.slice(open + 1, close - 1) });
      at = close;
    }
  };
  walk(text);
  return found;
}

/** Split a selector list on its top-level commas, leaving :is(a, b) whole. */
function splitSelectors(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < prelude.length; index += 1) {
    const char = prelude[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) { parts.push(prelude.slice(start, index)); start = index + 1; }
  }
  parts.push(prelude.slice(start));
  return parts.map((part) => part.trim()).filter(Boolean);
}

describe("the looks' stylesheets", () => {
  it("has a skin and a Home for every look, and loads every skin", () => {
    const loader = sources["./skins.ts"];
    for (const id of LOOK_IDS) {
      expect(Object.keys(sheets), id).toContain(`./${id}/skin.css`);
      if (id !== "launcher") expect(Object.keys(sources), id).toContain(`./${id}/Home.tsx`);
      expect(loader, id).toContain(`"./${id}/skin.css"`);
    }
  });

  it("scope a skin to its look and a look's other sheets to its own classes", () => {
    // The sheets come from a glob import: one that matched nothing would pass every check below
    // without checking a stylesheet (M54).
    expect(Object.keys(sheets).length).toBeGreaterThan(LOOK_IDS.length);
    for (const [path, css] of Object.entries(sheets)) {
      const [, id, file] = /^\.\/([a-z]+)\/([a-z-]+)\.css$/.exec(path) ?? [];
      if (!id) continue;
      const prefix = file === "skin" ? `:root[data-look="${id}"]` : `.${id}-`;
      const stray = selectors(css).filter((selector) => !selector.startsWith(prefix));
      expect(stray, path).toEqual([]);
    }
  });

  // The account menu has no Lock: the elevated session's button stays in the bar in every look, so
  // whoever raised it can always see until when, and drop it.
  it("never hide the elevated session's Lock, or the bar it sits in", () => {
    const holders = /(?:\.bar-lock|\.topbar-right|\.topbar|\.cc-topbar)(?::[a-z-]+(?:\([^)]*\))?)*$/;
    const hides = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|content-visibility\s*:\s*hidden)/;
    for (const [path, css] of Object.entries(sheets)) {
      const hiding = rules(css).filter((rule) => hides.test(rule.body)).flatMap((rule) => rule.selectors).filter((selector) => holders.test(selector));
      expect(hiding, path).toEqual([]);
    }
  });

  // A look's plain box rule outranks the shared ticked one unless the look draws ticked itself:
  // in five looks a ticked checkbox looked exactly like an empty one.
  it("draw a ticked and a half-ticked box, and a switch that is on, wherever they draw one", () => {
    for (const [path, css] of Object.entries(sheets)) {
      if (!path.endsWith("/skin.css")) continue;
      const all = selectors(css);
      if (all.some((selector) => selector.endsWith(".ui-check__mark"))) {
        expect(all.some((selector) => selector.includes(":checked") && selector.endsWith(".ui-check__mark")), `${path}: ticked`).toBe(true);
        expect(all.some((selector) => selector.includes(":indeterminate") && selector.endsWith(".ui-check__mark")), `${path}: half-ticked`).toBe(true);
      }
      if (all.some((selector) => selector.endsWith(".ui-switch__track"))) {
        expect(all.some((selector) => selector.includes('[aria-checked="true"]') && selector.endsWith(".ui-switch__track")), `${path}: on`).toBe(true);
      }
    }
  });

  it("key the shared sheets to the root element, and declare only faces in the fonts sheet", () => {
    for (const shared of ["./looks.css", "./access.css"]) {
      const stray = selectors(sheets[shared]).filter((selector) => !selector.startsWith(":root"));
      expect(stray, shared).toEqual([]);
    }
    expect(selectors(sheets["./fonts.css"])).toEqual([]);
  });
});

describe("a look on a touch screen", () => {
  it("grows back to 44 px every button, tab and segment it draws smaller", () => {
    for (const id of LOOK_IDS) {
      const css = (sheets[`./${id}/skin.css`] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
      if (!css) continue;
      const coarse = [...css.matchAll(/@media \(pointer: coarse\)[^{]*\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((match) => match[1]).join("\n");
      const outside = css.replace(/@media \(pointer: coarse\)[^{]*\{(?:[^{}]|\{[^{}]*\})*\}/g, "");
      for (const control of [".ui-button", ".ui-tabs__tab", ".ui-segmented__option"]) {
        const shrunk = [...outside.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(([, selector, body]) => selector.includes(control) && /min-height:\s*(?:[1-3]?\d|4[0-3])(?:\.\d+)?px/.test(body));
        if (!shrunk) continue;
        const restored = [...coarse.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(([, selector, body]) => selector.includes(control) && /min-height:\s*4[4-9]px/.test(body));
        expect(restored, `${id}: ${control} is drawn under 44 px and has no (pointer: coarse) rule`).toBe(true);
      }
    }
  });
});


/** Each custom property a rule declares, with its value and whether it is !important. */
function declarations(body: string): { name: string; value: string; important: boolean }[] {
  return [...body.matchAll(/(--[\w-]+)\s*:\s*([^;]*)/g)].map(([, name, raw]) => ({ name, value: raw.replace(/\s*!important\s*$/, ""), important: /!important\s*$/.test(raw) }));
}

const access = rules(sheets["./access.css"]);
const overridden = (applies: (selector: string) => boolean) => new Map(access.filter((rule) => rule.selectors.some(applies)).flatMap((rule) => declarations(rule.body)).filter((one) => one.important).map((one) => [one.name, one.value]));
/** A rule set on the root element itself, not on something inside it. */
const onRoot = (selector: string) => selector.startsWith(":root") && !/^:root\S*\s/.test(selector);

describe("text size, contrast and status colours over every look (M63)", () => {
  it("zooms by TEXT_SIZES' own values, and says so to the viewport lengths", () => {
    for (const size of TEXT_SIZES.filter((one) => one.id !== "normal")) {
      const rule = access.find((one) => one.selectors.includes(`:root[data-text-size="${size.id}"]`));
      expect(rule?.body.match(/(?:^|[\s;])zoom:\s*([\d.]+)/)?.[1], size.id).toBe(String(size.zoom));
      expect(rule?.body.match(/--page-zoom:\s*([\d.]+)/)?.[1], size.id).toBe(String(size.zoom));
    }
  });

  // Zoom scales vh and vw as well: a dialog capped at 100vh - 40px ran off a zoomed window.
  it("measures the window only through --viewport-h, --viewport-dh and --viewport-w", () => {
    const raw = /(?<![\w.-])\d+(?:\.\d+)?(?:[dsl]?v[hw]|vmin|vmax)\b/;
    const unscaled = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").filter((line) => raw.test(line) && !/^\s*--viewport-[a-z]+: calc\(1[dv]+[hw] \/ var\(--page-zoom, 1\)\);$/.test(line));
    expect(unscaled("a { max-height: calc(100vh - 40px); }\nb { font-size: clamp(12px, 3vw, 20px); }\nc { height: 92dvh; }")).toHaveLength(3);
    expect(unscaled("a { max-height: calc(100 * var(--viewport-h) - 40px); }\n  --viewport-h: calc(1vh / var(--page-zoom, 1));\nb { width: 12vwide; }")).toEqual([]);
    expect(Object.keys(everySheet).length).toBeGreaterThan(40);
    for (const [path, text] of [...Object.entries(everySheet), ...Object.entries(everyComponent)]) expect(unscaled(text), path).toEqual([]);
  });

  it("raises the contrast of every name a look or a scope over a page sets, with no name defined through itself", () => {
    const more = overridden((selector) => selector.startsWith(':root[data-contrast="more"]'));
    // The same names under prefers-contrast, whose rules are keyed to no attribute.
    const device = overridden((selector) => selector === ":root" || selector.startsWith(":root :is("));
    expect([...device.keys()].sort()).toEqual([...more.keys()].sort());
    for (const [name, value] of more) expect(device.get(name), `${name} under prefers-contrast`).toBe(value);
    const scopes = [".look-console", ".app-shell", ".signin-page"];
    // A scope that sets one of these names again, out of reach of the root's !important.
    for (const [path, css] of Object.entries(everySheet)) {
      if (path.endsWith("/access.css")) continue;
      for (const rule of rules(css)) {
        if (!declarations(rule.body).some((one) => more.has(one.name))) continue;
        for (const selector of rule.selectors) {
          expect(onRoot(selector) || scopes.some((scope) => selector.includes(scope)), `${path}: ${selector}`).toBe(true);
        }
      }
    }
    // An override reading a name whose own value reads the override back, on the same element,
    // would be a cycle, and a cycle leaves both names empty: no text colour, no border. A name an
    // element inherits is already worked out, so only one element's own rules can close a loop: the
    // root's rules (a theme and a look apply together), or one rule inside the page.
    const cycles = (own: { selectors: string[]; body: string }[], where: string) => {
      const reads = new Map<string, Set<string>>();
      for (const rule of own) {
        for (const one of declarations(rule.body)) {
          const names = reads.get(one.name) ?? new Set<string>();
          for (const [, read] of one.value.matchAll(/var\((--[\w-]+)/g)) names.add(read);
          reads.set(one.name, names);
        }
      }
      const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
        if (from === target) return true;
        if (seen.has(from)) return false;
        seen.add(from);
        return [...(reads.get(from) ?? [])].some((next) => reaches(next, target, seen));
      };
      return [...more].flatMap(([name, value]) => [...value.matchAll(/var\((--[\w-]+)/g)].filter(([, read]) => reaches(read, name)).map(([, read]) => `${where}: ${name} reads ${read}, which reads ${name}`));
    };
    const others = Object.entries(everySheet).filter(([path]) => !path.endsWith("/access.css")).flatMap(([, css]) => rules(css));
    const override = { selectors: [":root"], body: [...more].map(([name, value]) => `${name}: ${value};`).join("\n") };
    const plantedLoop = { selectors: [":root"], body: "--border-strong: var(--border);" };
    expect(cycles([plantedLoop, override], "planted")).not.toEqual([]);
    expect(cycles([...others.filter((rule) => rule.selectors.some(onRoot)), override], ":root")).toEqual([]);
    for (const rule of others.filter((one) => !one.selectors.some(onRoot) && declarations(one.body).some((d) => more.has(d.name)))) {
      expect(cycles([rule, override], rule.selectors.join(", "))).toEqual([]);
    }
  });

  it("turns every good-status name blue, in each place a look sets one", () => {
    const palette = overridden((selector) => selector.startsWith(':root[data-status-palette="cb"]'));
    const family = /^--(?:status-good|success|text-success|surface-good|border-good|border-success|text-good|risk-low|lx-good|cc-green|ty-green)(?:-[\w-]+)?$/;
    const named = new Set<string>();
    for (const [path, css] of Object.entries(everySheet)) {
      if (path.endsWith("/access.css")) continue;
      for (const rule of rules(css)) {
        for (const one of declarations(rule.body)) {
          if (!family.test(one.name)) continue;
          named.add(one.name);
          // Inside the page, a name may be set again only as one of the names turned blue at the root.
          const followsRoot = /^var\(--(?:lx-good|cc-green|status-good|success|text-success)[\w-]*\)$/.test(one.value.trim()) || one.value.trim() === "transparent";
          for (const selector of rule.selectors) {
            expect(onRoot(selector) || selector.includes(".look-console") || followsRoot, `${path}: ${selector} sets ${one.name}`).toBe(true);
          }
        }
      }
    }
    expect(named.size).toBeGreaterThan(20);
    expect([...named].filter((name) => !palette.has(name))).toEqual([]);
  });
});
