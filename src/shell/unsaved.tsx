import { useEffect } from "react";
import { Button, Sheet } from "../ui";

/*
 * Changes not saved, held by a page (M111, audit usability 2.1). The pages change in-app by
 * pushState, so the browser's `beforeunload` never fires for them: an owner who edited an agent's
 * rules and pressed Apps in the sidebar lost the edits without a word. A page whose form holds
 * changes says so here; the shell asks before it opens another page, and before Back or Forward
 * takes the page away.
 */

interface Held { words: string; href: string }
const held = new Map<symbol, Held>();

/**
 * While `words` is set, the page holds changes not saved; `words` says what leaving drops. The
 * address is kept as it stands now: a page guards its own tabs while it holds changes, so this is
 * still its address when Back has moved on and the shell puts it back.
 */
export function useUnsavedChanges(words: string | null): void {
  useEffect(() => (words ? holdUnsaved(words) : undefined), [words]);
}

/** The hook's work, outside React; answers the release. */
export function holdUnsaved(words: string): () => void {
  const key = Symbol("unsaved");
  held.set(key, { words, href: window.location.href });
  return () => { held.delete(key); };
}

/** What a page holds, or null when nothing is held. */
export function unsavedChanges(): Held | null {
  for (const value of held.values()) return value;
  return null;
}

export function LeaveSheet({ words, onStay, onLeave }: { words: string; onStay: () => void; onLeave: () => void }) {
  return (
    <Sheet side="center" size="sm" kicker="Changes not saved" title="Leave this page?" onClose={onStay}
      footer={<><Button variant="ghost" onClick={onLeave}>Drop the changes</Button><Button variant="primary" onClick={onStay}>Keep editing</Button></>}>
      <p>{words}</p>
    </Sheet>
  );
}
