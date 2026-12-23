/**
 * Memory as people see and edit it: an agent's Memory tab for the owner and its maker (what it
 * learned, what others share with it, its past runs, the conversation), the pages for-everyone agents
 * keep (M115), and the owner's edits, Trust and Forget. Part of the agents service (service.mjs),
 * which hands it what it uses (M70: moved out of service.mjs).
 */
import { sanitizeUntrusted } from "../../packages/harness/src/index.mjs";
import { learnedFor, refuse } from "./common.mjs";
import { roleAtLeast } from "./tool-catalog.mjs";

/**
 * @param {{
 *   store: any, state: any, now: BoxPilot.Agents.Now, audit: BoxPilot.Agents.Audit, redact: BoxPilot.Agents.Redact,
 *   personOf: BoxPilot.Agents.PersonOf, agentFor: (person: any, agentId: string, options?: { edit?: boolean }) => any,
 *   canEdit: (person: any, agent: any) => boolean, moduleSettings: () => any, runtimeSettings: () => any,
 *   embedModelName: () => string | null, ownNotes: (agentId: string, readRole: string, options: { limit: number }) => any[],
 *   stale: (item: any) => boolean, readableItem: (person: any, agent: any, kind: string, id: string) => any,
 *   sharingFor: (agent: any) => any, presentFinding: (finding: any, names: Map<string, string>) => any,
 *   usableFindings: (readRole: string, options?: { agentId?: string | null, exceptAgentId?: string | null, toCloud?: boolean }) => any[],
 *   pendingEmbeddings: () => any, itemReach: (item: any) => number | null,
 *   noteHopFor: (source: any, readRole: string) => number | null,
 *   noteItem: (note: any, reader: any, readRole: string, options: { own: boolean, from: any, readAs: any, agents?: any }) => any,
 *   unwarn: (key: string) => void, wordsHeld: (note: any, reader: any, readRole: string, readAs: any, agents?: any) => boolean,
 * }} deps
 */
export function createAgentMemoryTab({ store, state, now, audit, redact, personOf, agentFor, canEdit, moduleSettings, runtimeSettings, embedModelName, ownNotes, stale, readableItem, sharingFor, presentFinding, usableFindings, pendingEmbeddings, itemReach, noteHopFor, noteItem, unwarn, wordsHeld }) {
  /**
   * What an agent remembers, by tier: the notes it keeps (pinned first), what other agents share
   * with it, what its past runs found, and the conversation with the person asking. For the owner
   * and the person who made the agent.
   */
  function memoryOf(caller, agentId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId);
    if (!canEdit(person, agent)) refuse(403, "An agent's memory is for the owner and the person who made it", "forbidden");
    const agentNames = new Map(store.listAgents().map((entry) => [entry.id, entry.name]));
    // Which are indexed, not the vectors themselves: only the model is compared.
    const vectors = store.vectorKeys(["note", "episode"]);
    const model = embedModelName();
    const indexed = (key) => vectors.get(key)?.model === model;
    const thread = store.getThread(agent.id, person.id);
    const sharing = sharingFor(agent);
    return {
      // M44: what it shared (fresh or not), and the other agents' fresh findings it can use, each as
      // far as the person looking may read.
      findings: {
        shared: store.listFindings({ agentId: agent.id }).filter((finding) => roleAtLeast(person.role, finding.readRole)).map((finding) => presentFinding(finding, agentNames)),
        usable: sharing.useFindings ? usableFindings(person.role, { exceptAgentId: agent.id }).map((finding) => presentFinding(finding, agentNames)) : [],
      },
      facts: ownNotes(agent.id, person.role, { limit: 200 }).map((note) => ({ ...presentNote(note, agent, person), indexed: indexed(`note:${note.id}`) })),
      // Another agent's shared note as this agent's runs read it (sweep 5: worked out against the
      // note's own agent, another account's words never showed here, and could not be trusted here).
      shared: store.listSharedNotes({ exceptAgentId: agent.id }).filter((note) => roleAtLeast(person.role, note.readRole)).map((note) => presentShared(note, agent, person, agentNames)),
      episodes: store.listEpisodes(agent.id, { limit: 100 }).filter((episode) => roleAtLeast(person.role, episode.readRole)).map((episode) => ({ ...episode, indexed: indexed(`episode:${episode.id}`) })),
      thread: thread ? { summary: thread.summary, turns: thread.turns, updatedAt: thread.updatedAt } : null,
      settings: { enabled: agent.spec.memory.enabled, share: agent.spec.memory.share, threads: agent.spec.memory.threads, turns: agent.spec.memory.turns, freshDays: agent.spec.memory.freshDays, maxNotes: agent.spec.memory.maxNotes, shareFindings: sharing.shareFindings, useFindings: sharing.useFindings },
      search: { byMeaning: moduleSettings().embeddings !== false && runtimeSettings().driver !== "llama-server", model, pending: pendingEmbeddings().length, vectors: store.countVectors() },
    };
  }

  /**
   * The pages for-everyone agents keep (M115): their own notes that a viewer's run could have
   * written, for any signed-in person. A page learned by a run that read something like an
   * instruction, or in one person's question, waits for a Trust on the Memory tab before anyone else reads it here.
   */
  function docsOf(caller) {
    personOf(caller);
    const pages = [];
    let held = 0;
    for (const agent of store.listAgents()) {
      if (!agent.spec?.memory?.forEveryone) continue;
      for (const note of store.listNotes(agent.id, { limit: 200 })) {
        if (note.readRole !== "viewer") continue;
        if (noteHopFor(note.source, "viewer") !== null || learnedFor(note.source, state) !== null) { held += 1; continue; }
        pages.push({
          id: note.id, agentId: agent.id, agentName: agent.name, title: note.title, body: note.body, updatedAt: note.updatedAt,
          freshUntil: note.freshUntil, stale: stale(note), tools: Array.isArray(note.source?.tools) ? note.source.tools : [], editedBy: note.source?.editedBy?.role ?? null,
        });
      }
    }
    return { pages, held };
  }

  /**
   * The owner's change to a remembered fact: its words, how long it stays fresh, pinned, shared.
   * New words, or `trusted: true`, clear the flag a note carries from a run that read something
   * that looked like an instruction (sweep 3): that is the person who may change the agent saying
   * it is fine. Pinning, sharing or a new title alone does not.
   */
  function editMemory(caller, agentId, noteId, patch = {}) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId, { edit: true });
    if (!readableItem(person, agent, "note", noteId)) refuse(404, "There is no such note", "note_not_found");
    const title = patch.title === undefined ? undefined : sanitizeUntrusted(String(patch.title), { maxChars: 120, redact }).text.replace(/\n/g, " ");
    const body = patch.body === undefined ? undefined : sanitizeUntrusted(String(patch.body), { maxChars: 2_000, redact }).text;
    if (title !== undefined && !title) refuse(400, "A note needs a title", "invalid_note");
    if (body !== undefined && !body) refuse(400, "A note needs some words; forget it instead", "invalid_note");
    let freshUntil;
    if (patch.freshDays !== undefined) {
      if (patch.freshDays !== null && (!Number.isInteger(patch.freshDays) || patch.freshDays < 1 || patch.freshDays > 365)) refuse(400, "A note stays fresh 1 to 365 days, or always", "invalid_note");
      freshUntil = patch.freshDays === null ? null : new Date(now().getTime() + patch.freshDays * 86_400_000).toISOString();
    }
    const note = store.updateNote(agent.id, noteId, { title, body, freshUntil, pinned: typeof patch.pinned === "boolean" ? patch.pinned : undefined, shared: typeof patch.shared === "boolean" ? patch.shared : undefined, trusted: patch.trusted === true, by: { id: person.id, role: person.role } });
    if (!note) refuse(404, "There is no such note", "note_not_found");
    // The owner cleared its flag: flagged again some day, it is news again.
    if (!note.source?.injection) unwarn(`note:${note.id}`);
    audit("agents.memory.edited", { actorId: person.id, subjectId: agent.id, details: { note: note.id, pinned: note.pinned, shared: note.shared, ...(patch.trusted === true ? { trusted: true } : {}) } });
    return presentNote(note, agent, person);
  }

  /**
   * A fact as the Memory tab shows it to `person`: flagged as far as their runs would be (sweep 4:
   * an operator's Trust clears it for their runs, not the owner's), and whether its words are
   * another account's, held to them in those runs (`othersWords`) - either is theirs to trust, when
   * they may change the agent.
   */
  const presentNote = (note, agent, person) => ({
    ...note, source: { ...note.source, injection: noteHopFor(note.source, person.role) !== null }, othersWords: wordsHeld(note, agent, person.role, person.id ?? null), stale: stale(note),
  });

  /**
   * Another agent's shared note on `reader`'s Memory tab, for `person`: flagged and held as far as
   * the reader's runs reading as they may would be (itemReach, wordsHeld), with its own agent, which
   * is where Trust goes - for whoever may change that agent (sweep 5).
   */
  function presentShared(note, reader, person, agentNames) {
    const writer = store.getAgent(note.agentId);
    const item = noteItem(note, reader, person.role, { own: false, from: agentNames.get(note.agentId) ?? "another agent", readAs: person.id ?? null });
    return {
      id: note.id, agentId: note.agentId, title: note.title, body: note.body, from: item.from, updatedAt: note.updatedAt, stale: stale(note),
      injection: itemReach(item) !== null, othersWords: item.held, canTrust: Boolean(writer) && canEdit(person, writer),
    };
  }

  /**
   * A person's own conversation with an agent (M107): what it keeps of their earlier questions and
   * its answers, which the next question reads. Anyone who may ask the agent sees their own, and
   * forgets it with forgetMemory's "thread"; no one sees another's.
   */
  function ownConversation(caller, agentId) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId);
    const thread = store.getThread(agent.id, person.id);
    return {
      kept: Boolean(agent.spec.memory.threads),
      turns: agent.spec.memory.turns,
      thread: thread ? { summary: thread.summary, turns: thread.turns, updatedAt: thread.updatedAt } : null,
    };
  }

  /** Forget: a fact, a past run's episode, or the whole conversation. Really deleted, embedding and all. */
  /**
   * @param {any} caller
   * @param {string} agentId
   * @param {{ kind?: string, id?: string | null }} [body]
   */
  function forgetMemory(caller, agentId, { kind, id = null } = {}) {
    const person = personOf(caller);
    const agent = agentFor(person, agentId);
    const forgotten = kind === "thread"
      ? store.deleteThread(agent.id, person.id)
      : (() => {
        if (!canEdit(person, agent)) refuse(403, "Only the owner and the person who made it change what it remembers", "forbidden");
        if (!["note", "episode"].includes(kind)) return refuse(400, "Forget a note, an episode or the conversation", "invalid_memory");
        if (!readableItem(person, agent, kind, id)) return false;
        return kind === "note" ? store.deleteNote(agent.id, String(id ?? "")) : store.deleteEpisode(agent.id, String(id ?? ""));
      })();
    if (!forgotten) refuse(404, "There is nothing like that to forget", "memory_not_found");
    if (kind !== "thread") unwarn(`${kind}:${id}`);
    audit("agents.memory.forgotten", { actorId: person.id, subjectId: agent.id, details: { kind } });
    return { forgotten: true };
  }

  return { memoryOf, ownConversation, docsOf, editMemory, forgetMemory };
}
