import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button, CodeBlock, EmptyState, Notice, SearchField, Segmented, Switch } from "../../ui";
import { runRead } from "./appState";
import { findLines, marked } from "./logFind";
import type { CatalogContext, Entry } from "./types";

const helperNames: Record<string, string> = { vpn: "VPN", redis: "Redis", mongo: "MongoDB", rabbitmq: "RabbitMQ", ollama: "Ollama", unbound: "Unbound", memcached: "Memcached", meilisearch: "Meilisearch", cadvisor: "cAdvisor", chrome: "Chrome" };
/** What to call a helper container: a manifest gives it an id ("node-exporter", "vpn"), not a name. */
const helperLabel = (id: string) => helperNames[id] ?? id.replace(/[-_]+/g, " ");

const lineChoices = ["200", "1000"] as const;
const count = (value: number) => value.toLocaleString("en-US");

/**
 * An app's newest log lines, from its own container or, for an app with helpers, from one of theirs,
 * with a find (M60): the lines that hold what is typed, or errors and warnings only, the lines
 * between them counted, and the lines around a match when asked for.
 */
export function LogsTab({ entry, ctx }: { entry: Entry; ctx: CatalogContext }) {
  const { manifest } = entry;
  const helpers = manifest.sidecars ?? [];
  const [container, setContainer] = useState<string>(manifest.id);
  const [howMany, setHowMany] = useState<(typeof lineChoices)[number]>("200");
  const [lines, setLines] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [query, setQuery] = useState("");
  const [errorsOnly, setErrorsOnly] = useState(false);
  const [around, setAround] = useState(false);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");

  // Only the newest read is shown: a slower one for another container came in after it and put its
  // lines under this one's name.
  const latest = useRef(0);
  const read = useCallback(async (which: string, size: string) => {
    const mine = ++latest.current;
    setReading(true);
    setError(null);
    try {
      const { response, body } = await runRead<{ lines?: string[] }>(ctx.csrfToken, "app.logs", { id: manifest.id, lines: Number(size), ...(which !== manifest.id ? { container: which } : {}) });
      if (!response.ok) throw new Error(body.error ?? "Could not read logs");
      if (mine === latest.current) setLines(body.result?.lines ?? []);
    } catch (requestError) {
      if (mine === latest.current) setError(requestError instanceof Error ? requestError.message : "Could not read logs");
    } finally {
      if (mine === latest.current) setReading(false);
    }
  }, [ctx.csrfToken, manifest.id]);
  // An app whose container is gone (the nightly clean-up removes stopped ones) has no logs to read:
  // asking only failed with Docker's "No such container", and Read again failed the same way.
  const noContainer = container === manifest.id && entry.live?.container?.exists === false;
  useEffect(() => { if (!noContainer) void read(container, howMany); }, [read, container, howMany, noContainer]);

  const finding = Boolean(query.trim()) || errorsOnly;
  const found = useMemo(() => (finding && lines ? findLines(lines, { query, errorsOnly, around: around ? 2 : 0 }) : null), [finding, lines, query, errorsOnly, around]);
  useEffect(() => setCopied("idle"), [found]);
  const shownText = found ? found.rows.flatMap((row) => (row.kind === "line" ? [row.text] : [])).join("\n") : "";
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("no clipboard");
      await navigator.clipboard.writeText(shownText);
      setCopied("copied");
    } catch { setCopied("failed"); }
  };

  const label = container === manifest.id ? `Logs for ${manifest.name}` : `Logs for ${manifest.name}'s ${helperLabel(container)}`;
  return (
    <div className="catalog-tab">
      <div className="catalog-inline catalog-logs__bar">
        {helpers.length > 0 && (
          <Segmented label="Logs from" value={container} onChange={setContainer} options={[{ value: manifest.id, label: manifest.name }, ...helpers.map((helper) => ({ value: helper.id, label: `its ${helperLabel(helper.id)}` }))]} />
        )}
        {!noContainer && <Segmented label="Lines" value={howMany} onChange={setHowMany} options={lineChoices.map((value) => ({ value, label: `Last ${count(Number(value))}` }))} />}
        {!noContainer && <Button onClick={() => void read(container, howMany)} busy={reading}>Check again</Button>}
      </div>
      {!noContainer && (
        <div className="catalog-inline catalog-logs__find">
          <SearchField className="catalog-logs__query" label="Find in the logs" placeholder="Find…" value={query} onValueChange={setQuery} />
          <Switch checked={errorsOnly} onChange={setErrorsOnly} label="Errors and warnings only" />
          {found && lines && <span className="catalog-logs__count" role="status">{count(found.matches)} of {count(lines.length)} lines</span>}
        </div>
      )}
      {error && !noContainer && <Notice tone="danger" live title="The logs could not be read">{error}</Notice>}
      {noContainer
        ? <EmptyState title={`${manifest.name} has no container right now`}>So there are no logs to read. Starting it from Overview builds the container again, and Repair puts back one the clean-up removed in one click; its logs are here once it runs.</EmptyState>
        : found
          ? (
            <div className="catalog-logs__found">
              {found.matches === 0
                ? <EmptyState title={query.trim() ? `No lines hold “${query.trim()}”` : "No errors or warnings"}>{errorsOnly && query.trim() ? "Among the errors and warnings, in " : "In "}the last {count(lines?.length ?? 0)} lines. Reading more lines, or clearing the box, shows more.</EmptyState>
                : (
                  <pre className="catalog-logs__lines" tabIndex={0} aria-label={`${label}, matching lines`}>
                    {found.rows.map((row, index) => (row.kind === "gap"
                      ? <span key={`gap-${index}`} className="catalog-logs__gap">· {count(row.count)} {row.count === 1 ? "line" : "lines"} between ·</span>
                      : <span key={row.index} className={row.match ? "catalog-logs__line" : "catalog-logs__line catalog-logs__line--around"}>
                        {marked(row.text, query).map((part, at) => (part.hit ? <mark key={at}>{part.text}</mark> : part.text))}
                      </span>))}
                  </pre>
                )}
              <div className="catalog-inline catalog-logs__foot">
                <span className="catalog-logs__note">{query.trim() ? "Matching lines only. Clear the box to see everything again." : "Errors and warnings only. Switch it off to see everything again."}</span>
                {found.matches > 0 && <Switch checked={around} onChange={setAround} label="Show lines around a match" />}
                {found.matches > 0 && <Button variant="ghost" onClick={() => void copy()}>{copied === "copied" ? "Copied" : copied === "failed" ? "Copy refused: select the lines instead" : `Copy these ${count(found.shown)}`}</Button>}
              </div>
            </div>
          )
          : (
            <CodeBlock label={label} meta={lines ? `last ${count(lines.length)} lines` : undefined} follow empty={lines === null ? "Reading…" : "(no output)"} maxHeight="calc(100 * var(--viewport-h) - 360px)">
              {(lines ?? []).join("\n")}
            </CodeBlock>
          )}
    </div>
  );
}
