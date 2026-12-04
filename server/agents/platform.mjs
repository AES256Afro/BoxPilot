/**
 * What an agent knows of the house it lives in (M68). The platform card (platform-card.json, built
 * from the UI's own words by scripts/platform-card.mjs) gives BoxPilot's pages and what is on each;
 * the registry gives its operations, grouped by area, with their tiers. Out of them come one chunk
 * per page and per area of operations, which docs.search finds, and the places help.where answers
 * "where do I..." with: every page and every feature the command bar can open. None of it is put
 * in a prompt whole; a run reads what it searches for.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createBm25, fuseRankings, tokenize, whoMayRun } from "../assistant/knowledge.mjs";

/** @type {{ pages: Array<{ id: string, name: string, menu: string, inMenu: boolean, title: string, description: string, words?: string, features: Array<{ label: string, tab?: string, words?: string }> }> }} */
export const platformCard = JSON.parse(readFileSync(new URL("./platform-card.json", import.meta.url), "utf8"));

/** How each tier asks, in the words the approval dialog uses. */
const tierWords = { low: "low tier: runs at once", medium: "medium tier: a preview, then one confirmation", high: "high tier: the password and a typed confirmation" };
const tierOf = (operation) => tierWords[operation.risk] ?? `${operation.risk} tier`;

/** A page as a person finds it: by the word the menu shows, with its longer name where they differ. */
const pageName = (page) => (page.menu === page.name ? `the ${page.menu} page` : `the ${page.menu} page (${page.name})`);

/** Longer areas cut at lines into pieces of at most this many characters, as the documents are. */
const maxChunkChars = 1_200;

function piecesOf(lines) {
  const pieces = [];
  let current = "";
  for (const line of lines) {
    const joined = current ? `${current}\n${line}` : line;
    if (joined.length > maxChunkChars && current) { pieces.push(current); current = line; } else current = joined;
  }
  if (current) pieces.push(current);
  return pieces;
}

const chunked = new WeakMap();

/**
 * One chunk per page (what it is for and the features on it) and per area of operations (each
 * one's id, title, tier and who may run it), the area cut where it is long. `kind` is "page" or
 * "area"; docs.search reads pages with BoxPilot's documents and areas with its operations.
 *
 * @param {{ list: () => any[] } | null | undefined} registry
 */
export function platformChunks(registry) {
  const cached = registry ? chunked.get(registry) : null;
  if (cached) return cached;
  const pages = platformCard.pages.map((page) => ({
    id: `page:${page.id}`,
    kind: "page",
    title: `BoxPilot page: ${page.menu}${page.menu === page.name ? "" : ` (${page.name})`}`,
    ref: { page: page.id },
    text: [
      `${page.inMenu ? `${page.menu}, in the menu` : `${page.name}, not in the menu: the search bar at the top finds it`}. ${page.description}`,
      page.features.length ? `On it: ${page.features.map((feature) => feature.label).join("; ")}.` : null,
    ].filter(Boolean).join("\n"),
    weight: 1,
  }));
  const areas = new Map();
  for (const operation of registry?.list().filter((entry) => !entry.internal) ?? []) {
    const area = String(operation.id).split(".")[0];
    if (!areas.has(area)) areas.set(area, []);
    areas.get(area).push(`${operation.id}: ${operation.title} (${tierOf(operation)}; ${whoMayRun(operation)} may run it)`);
  }
  const areaChunks = [...areas].flatMap(([area, lines]) => {
    const parts = piecesOf(lines);
    return parts.map((text, index) => ({
      id: `area:${area}${parts.length > 1 ? `~${index + 1}` : ""}`,
      kind: "area",
      title: `BoxPilot operations: ${area}${parts.length > 1 ? ` (part ${index + 1} of ${parts.length})` : ""}`,
      ref: { area },
      text,
      weight: 1,
    }));
  });
  const chunks = [...pages, ...areaChunks];
  if (registry) chunked.set(registry, chunks);
  return chunks;
}

/**
 * Every place the command bar opens: each page, and each feature a page lists or the bar knows
 * by other words. `text` is what it is found by.
 */
export const platformPlaces = platformCard.pages.flatMap((page) => [
  { id: `place:${page.id}`, page, feature: null, title: page.menu, text: [page.name, page.title, page.words, page.description].filter(Boolean).join("\n") },
  ...page.features.map((feature, index) => ({ id: `place:${page.id}:${index}`, page, feature, title: feature.label, text: [feature.words, page.menu].filter(Boolean).join("\n") })),
]);

/**
 * Two-word verbs as one word, in what is searched and what is asked: "back up" was "back" and
 * "up", and "up" found Free up space for "back up Immich".
 */
const canon = (text) => String(text ?? "").replace(/\bback(?:ed|ing)?[\s-]+up\b/gi, "backup").replace(/\bset(?:ting)?[\s-]+up\b/gi, "setup")
  .replace(/\blog(?:ged|ging)?[\s-]+in\b/gi, "login").replace(/\bsign(?:ed|ing)?[\s-]+in\b/gi, "signin");
const termsOf = (text) => new Set(tokenize(canon(text)));

const placesIndex = createBm25(platformPlaces.map((place) => ({ title: canon(place.title), text: canon(place.text) })));
const placeTerms = platformPlaces.map((place) => termsOf(`${place.title}\n${place.text}`));
const vocabulary = new Set(placeTerms.flatMap((terms) => [...terms]));

/** What a request does rather than where: set aside when it says anything else ("set up a UPS" is about the UPS). */
const verbs = new Set(["setup", "change", "turn", "switch", "configure", "enable", "disable", "see", "find", "show", "view", "open", "get", "go", "use", "make", "add", "remove", "edit", "manage"]);

/** The asked words the places know, without the verbs when any other is left. */
function askedTerms(task) {
  const known = [...termsOf(task)].filter((term) => vocabulary.has(term));
  const things = known.filter((term) => !verbs.has(term));
  return things.length ? things : known;
}

/**
 * The places that answer "where do I..." best first: by words, each sharing two of the asked
 * words or the only one, and by meaning too when the request's embedding and the places' own are
 * both at hand (`vectorOf` gives a place's, or null).
 *
 * @param {string} task
 * @param {{ limit?: number, vector?: Float32Array | null, vectorOf?: ((id: string) => Float32Array | null) | null }} [options]
 */
export function searchPlaces(task, { limit = 3, vector = null, vectorOf = null } = {}) {
  const asked = askedTerms(task);
  const wanted = Math.min(2, asked.length);
  const byWords = [...placesIndex.search(asked)].filter(([index]) => asked.filter((term) => placeTerms[index].has(term)).length >= wanted)
    .sort((a, b) => b[1] - a[1]).map(([index]) => index);
  const lists = [byWords];
  if (vector && vectorOf) {
    const near = [];
    platformPlaces.forEach((place, index) => {
      const stored = vectorOf(place.id);
      // A vector from another model's size says nothing about this one's.
      if (!stored || stored.length !== vector.length) return;
      let sum = 0;
      for (let at = 0; at < Math.min(stored.length, vector.length); at += 1) sum += stored[at] * vector[at];
      near.push([index, sum]);
    });
    if (near.length) lists.push(near.sort((a, b) => b[1] - a[1]).map(([index]) => index));
  }
  const ranked = lists.length > 1 ? fuseRankings(lists).map(([index]) => index) : byWords;
  return ranked.slice(0, limit).map((index) => platformPlaces[index]);
}

/** help.where's answer is at most this long: it is read by a small model with little room. */
export const whereChars = 600;
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** One place as a person would be told it. */
function placeWords(place) {
  const { page, feature } = place;
  if (!feature) return page.inMenu ? `Open ${pageName(page)} from the menu: ${page.description}` : `${page.name} is not in the menu: type "${page.name}" in the search bar at the top. ${page.description}`;
  return `${feature.label} is on ${pageName(page)}: type "${feature.label}" in the search bar at the top to open it there.`;
}

/**
 * help.where (M68): the page and feature a task is done on, and the registered operation that
 * matches it with its tier and who may run it, in under 600 characters. `operations` is whether
 * the owner lets agents read the registry (the knowledge switch docs.search obeys); `knowledge`
 * the agents' index, whose operation chunks are searched by words.
 *
 * @param {string} task
 * @param {{ registry?: any, knowledge?: any, operations?: boolean, vector?: Float32Array | null, vectorOf?: ((id: string) => Float32Array | null) | null }} [options]
 */
export function whereAnswer(task, { registry = null, knowledge = null, operations = true, vector = null, vectorOf = null } = {}) {
  const places = searchPlaces(task, { limit: 2, vector, vectorOf });
  const lines = [];
  if (places.length) {
    lines.push(placeWords(places[0]));
    // The second place, unless it is only the page the first is on.
    const other = places[1];
    if (other && (other.feature || other.page !== places[0].page)) lines.push(other.feature ? `Also: ${other.feature.label}, on ${pageName(other.page)}.` : `Also: ${pageName(other.page)}.`);
  }
  if (operations && registry && knowledge) {
    // The operation's own id and title must share a word with what was asked, and with the place
    // found when there is one: ranked by its whole description, "which ports are open" found an
    // operation whose parameters mention a port.
    const asked = termsOf(task);
    const near = places[0] ? termsOf(`${places[0].title}\n${places[0].text}`) : null;
    const shares = (terms, other) => [...terms].some((term) => other.has(term));
    const operation = knowledge.search(canon(task), { limit: 4, kinds: ["operation"] })
      .map((found) => registry.get(found.chunk.ref?.operationId))
      .find((entry) => { if (!entry) return false; const named = termsOf(`${entry.id}\n${entry.title}`); return shares(named, asked) && (!near || shares(named, near)); });
    if (operation) lines.push(`The operation that matches: ${operation.id}, "${operation.title}" (${tierOf(operation)}; ${whoMayRun(operation)} may run it).`);
  }
  if (!lines.length) return `No page or feature matched "${clip(String(task), 80)}". Name only a page from the menu, or say you do not know where it is.`;
  return clip(lines.join("\n"), whereChars);
}

/** The key and hash a stored embedding is filed under: the library's (library.mjs), so an index run fills these too. */
export const platformKey = (id) => `platform:${id}`;
export const platformTextHash = (text) => createHash("sha256").update(String(text)).digest("hex").slice(0, 32);

/** Each place help.where may answer with, by its id and the text it is found by. */
export const platformItems = () => platformPlaces.map((place) => ({ id: place.id, text: `${place.title}\n${place.text}` }));

/**
 * What an index run embeds of the platform for help.where's meaning search (M68): each place, compared
 * with the request's embedding only while the text it was made from is unchanged. Not the page and
 * area chunks: docs.search's documents have no embeddings under the agents' model, and blended with
 * them the pages would rank above the documents for having two lists to the documents' one.
 */
export const platformEmbeddingItems = () => platformItems().map((item) => ({ key: platformKey(item.id), text: item.text }));

/**
 * The stored embeddings of these platform items under `model`, as a lookup by item id: the ones
 * made from other text or by another model are left out.
 *
 * @param {{ vectorsFor: (keys: string[]) => Map<string, { model: string, vector: any, textHash: string }> }} store
 * @param {string} model
 * @param {Array<{ id: string, text: string }>} items
 * @param {(blob: any) => Float32Array | null} decode
 */
export function platformVectors(store, model, items, decode) {
  const stored = store.vectorsFor(items.map((item) => platformKey(item.id)));
  const found = new Map();
  for (const item of items) {
    const entry = stored.get(platformKey(item.id));
    if (entry && entry.model === model && entry.textHash === platformTextHash(item.text)) found.set(item.id, decode(entry.vector));
  }
  return found;
}
