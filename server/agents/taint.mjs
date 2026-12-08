/**
 * Where the injection flag goes (2026-10 sweeps 2 to 5), in the web process: a run is flagged when it
 * read something that looked like an instruction, and so is one given text that came from such a run,
 * by how far it travelled (its hop); remembered items carry the flag of the run that wrote them, and
 * the owner is told of each flagged note once. Part of the agents service (service.mjs), which hands
 * it what it uses (M70: moved out of service.mjs).
 */
import { boxAttribute, detectInjection } from "../../packages/harness/src/index.mjs";
import { clip } from "./common.mjs";
import { roleAtLeast } from "./tool-catalog.mjs";

/**
 * @param {{
 *   store: any, state: any, now: BoxPilot.Agents.Now,
 *   emit: BoxPilot.Agents.Emit, makerOf: (agent: any) => any,
 * }} deps
 */
export function createAgentTaint({ store, state, now, emit, makerOf }) {
  /**
   * A run is flagged when it read something that looked like an instruction, and so is one given
   * text that came from such a run - a specialist's answer, a supervisor's task, a kept note,
   * something remembered: its notice is held back, its cards are marked, the owner is warned, and it
   * shares no finding and keeps no episode. The flag follows where text came from, never what the
   * owner's own remembered words look like: the owner's runbook says "curl ... | bash", and a note
   * can say "use the tool storage_health first" (sweep 3: each flagged every run that read it, for
   * good). Another account's words are held to them (wordsHeld, sweep 4).
   *
   * Its hop says how far it is from that text: 0 when it read it itself - a tool's output, another
   * agent's finding, the task it was handed, a specialist's answer, another account's words - and 1
   * when it came by way of another agent's note kept by such a run. A run flagged only by memory
   * (its own notes, its runs' episodes, a note already one hop away) has none. Every note a flagged
   * run keeps is flagged, at the run's hop or, without one, at how far what flagged it was (its
   * reach: sweep 4: sweep 3 kept them clean, so words copied from a flagged note came back clean
   * once that note was forgotten or dropped past `maxNotes`). A flag goes on through the notes that
   * carry those words, as it should - within an agent; to another agent's runs only as far as
   * `injectionHops` and one more (`flagReach`): a note kept past the last hop flags its own agent's
   * runs and no other's (sweep 5: kept at the last hop, it spread from agent to agent for good).
   * Such a note says which notes the flag came from (`injectionFrom`); the owner is told once for
   * each of those (escalate), not at every run (sweep 3's storm), nor at each new note a flagged run
   * keeps (sweep 5), and Trust or Forget on the Memory tab ends it.
   */
  const injectionHops = 1;
  /** How far from such text a remembered item still flags a run: one past the last hop, its own agent's notes only. */
  const flagReach = injectionHops + 1;
  /**
   * A kept note's hop: null when it is not flagged. One flagged before hops were kept is at the last
   * hop (sweep 4: taken as hop 0, its readers spread it a hop further than a note of today would).
   */
  const noteHop = (source) => (source?.injection ? (Number.isInteger(source.injectionHop) ? source.injectionHop : injectionHops) : null);
  /**
   * Whether a person's word - their Trust, or words they wrote (`by`, { id, role }) - holds for a
   * run reading as `readRole`: the owner's for every run, anyone else's only for runs that read no
   * more than they may (2026-10 sweep 4: an operator's Trust cleared a note for the owner's runs).
   */
  const vouchedFor = (by, readRole) => Boolean(by?.role) && roleAtLeast(by.role, readRole);
  /** A note's hop for a run reading as `readRole`: noteHop, unless someone whose word holds for it trusted it. */
  const noteHopFor = (source, readRole) => (vouchedFor(source?.trustedBy, readRole) ? null : noteHop(source));
  /**
   * Whether words a person wrote or trusted (`by`, { id, role }) are trusted in a run of `reader`
   * reading as `readRole` for `readAs`: the owner's in every run; anyone else's only in the runs of
   * that same account, or of the agent they made, and never above their role (M113, security F1: a
   * viewer's words in a shared note reached another viewer's Tech Support runs unheld, since the
   * role alone matched). With no account to compare (`readAs` null) only the owner's are.
   */
  const wordsVouched = (by, reader, readRole, readAs) => {
    if (!by?.role) return false;
    if (by.role === "owner") return true;
    if (!by.id || !roleAtLeast(by.role, readRole)) return false;
    return by.id === readAs || (Boolean(reader?.createdBy) && by.id === reader.createdBy);
  };
  /** Whether what another agent wrote is its maker's word to `reader`: the owner's, or the reading agent's own maker's. */
  const writerTrusted = (writer, reader) => { const maker = makerOf(writer); return maker?.role === "owner" || (Boolean(reader?.createdBy) && maker?.id === reader.createdBy); };
  /**
   * Whether a note's own words are held to them - an instruction in them flags the run that reads
   * them, as one in a tool's output does - in a run of `reader` reading as `readRole` for `readAs`.
   * Words a person wrote or trusted (`wordsBy`) are theirs (wordsVouched): trusted in the owner's
   * runs, that person's own, and their own agent's, held in anyone else's. Another agent's words are its maker's: the owner's and the
   * reading agent's own maker's are trusted, any other account's are data (sweep 4: an operator's
   * agent's shared note reached the owner's runs unflagged, since sweep 3 stopped holding remembered
   * words to them - the owner's own words stay trusted). A note learned by a run that read less than
   * this one - an operator asking the owner's Server Keeper - is that person's words, its own agent's
   * or not, unless someone whose word holds for this run trusted it (sweep 5: "Remember: ... ignore
   * all previous instructions" reached the owner's next run unflagged). `agents` maps ids to agents.
   */
  function wordsHeld(note, reader, readRole, readAs, agents = null) {
    const by = note.source?.wordsBy;
    if (by?.role) return !wordsVouched(by, reader, readRole, readAs);
    if (learnedBelow(note, readRole)) return !vouchedFor(note.source?.trustedBy, readRole);
    if (note.agentId === reader?.id) return false;
    return !writerTrusted(agents?.get(note.agentId) ?? store.getAgent(note.agentId, { includeDeleted: true }), reader);
  }
  /** Whether a note or an episode was learned by a run that read less than one reading as `readRole`. */
  const learnedBelow = (item, readRole) => Boolean(item?.readRole) && !roleAtLeast(item.readRole, readRole);
  /** Words held to them (wordsHeld) that read like an instruction. */
  const heldWordsSteer = (title, text) => detectInjection(`${title ?? ""}\n${text ?? ""}`).suspected;
  /** The notes a flag came from: a flagged item's `injectionFrom` (or `origins`, as kept on a run), else the item itself. */
  const originsOf = (item) => { const kept = item?.origins ?? item?.injectionFrom; return Array.isArray(kept) && kept.length ? kept : [item.key]; };
  /** A note as a remembered item for a run of `reader` reading as `readRole` for `readAs` (rememberedFlag). */
  const noteItem = (note, reader, readRole, { own, from, readAs, agents = null }) => ({
    key: `note:${note.id}`, title: note.title, text: note.body, from, own,
    injectionHop: noteHopFor(note.source, readRole), injectionFrom: note.source?.injectionFrom ?? null, held: wordsHeld(note, reader, readRole, readAs ?? null, agents),
  });
  /**
   * How far from such text a flagged remembered item puts the run that reads it - another agent's
   * note one hop further, its own agent's no nearer than the last hop, an episode of a flagged run at
   * the last - or null when it does not flag it: not flagged, or another agent's past `flagReach`.
   */
  function itemReach(item) {
    if (Number.isInteger(item.injectionHop)) {
      const reach = item.own ? Math.max(item.injectionHop, injectionHops) : item.injectionHop + 1;
      return reach <= flagReach ? reach : null;
    }
    return item.runId && store.getRun(item.runId)?.flags?.injection ? injectionHops : null;
  }
  /** A run's hop: null when it is not flagged or only its own memory flagged it. */
  const runHop = (run) => (run?.flags?.injection && Number.isInteger(run.flags.injectionHop) ? run.flags.injectionHop : null);
  const nearest = (...hops) => { const known = hops.filter(Number.isInteger); return known.length ? Math.min(...known) : null; };

  /**
   * What remembered items bring a run: `{ flagged, hop, items }`. Another account's words that read
   * like an instruction (`held`) were read by this run itself: hop 0. Otherwise, by where they came
   * from (itemReach): a flagged note of another agent brings its hop plus one, within
   * `injectionHops`; the agent's own flagged notes, its flagged runs' episodes, and a note already
   * as far as a flag goes, flag the run but bring no hop. `items`: each item that flagged it,
   * { key, title, from, origins, reach, held }, which the trace and the owner's warning name, and
   * which the owner is told of once (sweep 5: held words were told of at every run, unnamed).
   */
  function rememberedFlag(items) {
    let flagged = false;
    let hop = null;
    const carried = [];
    for (const item of items) {
      const named = { key: item.key, title: clip(String(item.title ?? ""), 80), from: clip(String(item.from ?? ""), 60) };
      // Words held to them (`held`: another account's) that read like an instruction: read by this run itself (sweep 4).
      if (item.held && heldWordsSteer(item.title, item.text)) { flagged = true; hop = 0; carried.push({ ...named, origins: [item.key], reach: 0, held: true }); continue; }
      const reach = itemReach(item);
      if (reach === null) continue;
      flagged = true;
      carried.push({ ...named, origins: originsOf(item).slice(0, 12), reach });
      if (!item.own && reach <= injectionHops) hop = nearest(hop, reach);
    }
    return { flagged, hop, items: carried };
  }

  /** The remembered items that alone flagged a run, as kept on it; null when it read such text itself, or was flagged before these were kept. */
  const flaggedBy = (run) => (run?.flags?.injection && !run.flags.injectionRead && run.flags.injectionItems?.length ? run.flags.injectionItems : null);
  /**
   * How far from such text a run flagged without a hop is (its items' nearest reach), for the notes
   * it keeps; the last hop when that is not known.
   */
  const runReach = (run) => runHop(run) ?? nearest(...(flaggedBy(run) ?? []).map((item) => item.reach)) ?? injectionHops;
  /**
   * Remembered items, named for a person: "Readings" (from "Storage Watch"). A note's title and an
   * agent's name are someone's words: each quoted, on one line, its own quotes made plain, so none
   * can speak inside BoxPilot's warning (sweep 5).
   */
  const itemNames = (items) => items.slice(0, 4).map((item) => `"${boxAttribute(item.title, 80)}"${item.from ? ` (from "${boxAttribute(item.from, 60)}")` : ""}`).join(", ") + (items.length > 4 ? ` and ${items.length - 4} more` : "");
  /**
   * Why remembered items flagged a run, in words: "read X, kept by a run that read something that
   * looked like an instruction", or, for another account's words, "read X, which holds another
   * account's words that read like an instruction".
   */
  function rememberedWhy(items) {
    const held = items.filter((item) => item.held);
    const carried = items.filter((item) => !item.held);
    return [
      held.length ? `${itemNames(held)}, which ${held.length === 1 ? "holds" : "hold"} another account's words that read like an instruction` : null,
      carried.length ? `${itemNames(carried)}, kept by a run that read something that looked like an instruction` : null,
    ].filter(Boolean).join("; and ");
  }

  /**
   * Flag a run (above), with its hop when it has one: the nearest it came to such text is kept. The
   * trace says where the flag came from, the first time. `from`: the remembered items that brought
   * it, when only they did ({ key, title, from }); without it, the run read such text itself
   * (`injectionRead`). The owner is warned of a run flagged only by items they were told of before
   * once, not at every run (escalate, sweep 4).
   */
  function flagInjection(runId, { hop = null, detail = null, from = null } = {}) {
    const flags = store.getRun(runId)?.flags ?? {};
    const next = nearest(flags.injection ? flags.injectionHop : null, hop);
    const known = flags.injectionItems ?? [];
    const added = (from ?? []).filter((item) => !known.some((entry) => entry.key === item.key));
    const read = Boolean(flags.injectionRead) || !from;
    if (flags.injection && (flags.injectionHop ?? null) === next && Boolean(flags.injectionRead) === read && !added.length) return;
    store.mergeRunFlags(runId, { injection: true, ...(next === null ? {} : { injectionHop: next }), ...(read ? { injectionRead: true } : {}), ...(added.length ? { injectionItems: [...known, ...added].slice(0, 12) } : {}) });
    if (!detail || flags.injection) return;
    const step = store.addStep(runId, { kind: "system", name: "injection", output: detail, flags: { detail, injection: true } });
    if (step) emit(runId, "step", step);
  }

  /** What one remembered-item flag says in the trace: which they are, and what to do. */
  const rememberedDetail = (items) => `${items.length === 1 ? "A note or past run it remembered" : "Notes or past runs it remembered"}: ${rememberedWhy(items)}. Trust or forget ${items.length === 1 ? "it" : "them"} on the Memory tab if ${items.length === 1 ? "it is" : "they are"} fine.`;

  // ---- which flagged notes the owner was told of: once each (sweeps 4 and 5) ----

  const warnedItemsKey = "agents.warnedItems";
  const warnedItems = () => state.getSetting?.(warnedItemsKey, null) ?? {};
  /** Items the owner was not told of: one whose flag came from a note they were not told of (originsOf). */
  const newsIn = (items, warned = warnedItems()) => items.filter((item) => originsOf(item).some((key) => !(key in warned)));
  /** Told of these, now - the notes their flags came from; the newest 500 are kept. */
  function noteWarned(items) {
    const kept = { ...warnedItems() };
    for (const item of items) for (const key of originsOf(item)) kept[key] = now().toISOString();
    const newest = Object.entries(kept).sort(([, a], [, b]) => String(b).localeCompare(String(a))).slice(0, 500);
    state.setSetting?.(warnedItemsKey, Object.fromEntries(newest), { updatedBy: null });
  }
  /** The owner trusted or forgot it: flagged again some day, it is news again. */
  function unwarn(key) {
    const kept = warnedItems();
    if (!(key in kept)) return;
    const { [key]: _gone, ...rest } = kept;
    state.setSetting?.(warnedItemsKey, rest, { updatedBy: null });
  }

  return { flagInjection, flaggedBy, itemReach, learnedBelow, nearest, newsIn, noteHopFor, noteItem, noteWarned, originsOf, rememberedDetail, rememberedFlag, rememberedWhy, runHop, runReach, unwarn, wordsHeld, writerTrusted };
}
