import { useCallback, useEffect, useState } from "react";
import { relativeTime } from "../../home/format";
import { Button, EmptyState, Notice, Panel, StatusChip } from "../../ui";
import { agentsApi, type DocPage, type ServerDocs, type ToolInfo } from "./api";
import { errorText, toolTitle } from "./format";
import { downloadNotes } from "./Memory";
import { Prose } from "./Prose";

/**
 * The pages for-everyone agents keep, for every signed-in role (M115): the Documentation Writer's
 * overview, apps, storage, network and restore pages, read here rather than on the staff-only
 * Memory tab.
 */
export function Docs({ now, tools }: { now: number; tools: ToolInfo[] | null }) {
  const [state, setState] = useState<ServerDocs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const read = useCallback(async () => {
    try { setState(await agentsApi.docs()); setError(null); } catch (requestError) { setError(errorText(requestError, "The server docs could not be read")); }
  }, []);
  useEffect(() => { void read(); }, [read]);

  if (!state) {
    return error
      ? <Notice tone="danger" live title="The server docs could not be read" action={<Button onClick={() => void read()}>Try again</Button>}>{error}</Notice>
      : <Panel title="Server docs" padded><p className="agents-quiet">Reading…</p></Panel>;
  }
  const held = state.held > 0 && (
    <Notice tone="warning">{state.held === 1
      ? "One page waits for the owner to check it on the Memory tab: the run that wrote it read something that looked like an instruction."
      : `${state.held} pages wait for the owner to check them on the Memory tab: the runs that wrote them read something that looked like an instruction.`}</Notice>
  );
  if (!state.pages.length) {
    return <>
      {held}
      <Panel title="Server docs" padded>
        <EmptyState title="No pages yet">An agent made from the Documentation Writer template writes them once a week: an overview, the apps, storage and backups, the network, and how to restore.</EmptyState>
      </Panel>
    </>;
  }
  const byAgent = new Map<string, DocPage[]>();
  for (const page of state.pages) byAgent.set(page.agentId, [...(byAgent.get(page.agentId) ?? []), page]);
  return (
    <div className="agents-docs">
      {held}
      {[...byAgent.values()].map((pages) => {
        const name = pages[0].agentName;
        const sorted = [...pages].sort((a, b) => overviewFirst(a.title) - overviewFirst(b.title) || a.title.localeCompare(b.title));
        return (
          <Panel key={pages[0].agentId} title={name} count={pages.length} meta="kept by an agent from what its tools showed"
            actions={<Button variant="ghost" onClick={() => downloadNotes(name, sorted, new Date(now))} aria-label={`Download ${name}'s pages as Markdown`}>Download as Markdown</Button>}>
            <nav className="agents-docs__contents" aria-label={`${name}'s pages`}>
              {sorted.map((page) => <a key={page.id} href={`#doc-${page.id}`}>{page.title}</a>)}
            </nav>
            {sorted.map((page) => (
              <article key={page.id} id={`doc-${page.id}`} className="agents-docs__page">
                <h3 className="agents-docs__title">{page.title}</h3>
                <p className="agents-docs__meta">
                  <span>{metaWords(page, now, tools)}</span>
                  {page.stale && <StatusChip status="warning">may be out of date</StatusChip>}
                </p>
                <Prose text={page.body} className="agents-docs__body" />
              </article>
            ))}
          </Panel>
        );
      })}
    </div>
  );
}

const metaWords = (page: DocPage, now: number, tools: ToolInfo[] | null) => [
  `Written ${relativeTime(page.updatedAt, now) ?? page.updatedAt.slice(0, 10)}`,
  page.tools.length ? ` from ${page.tools.map((id) => toolTitle(tools, id)).join(", ")}` : "",
  page.editedBy ? `; edited by the ${page.editedBy}` : "",
].join("");
const overviewFirst = (title: string) => (/\boverview\b/i.test(title) ? 0 : 1);
