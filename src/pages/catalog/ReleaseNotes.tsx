import { useEffect, useState } from "react";

/*
 * What a new version changes, in its update preview (M59): the catalog's link to the version's
 * release notes, and the notes themselves when they are on GitHub (read by the server, bounded,
 * shown as plain text). Nothing here decides anything: an update is still approved on its own.
 */

interface Notes { url: string | null; version: string | null; notes: string | null; name?: string | null; publishedAt?: string | null; error?: string }

export function ReleaseNotes({ id, version }: { id: string; version: string | null }) {
  const [read, setRead] = useState<Notes | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let gone = false;
    fetch(`/api/v1/catalog/${encodeURIComponent(id)}/release-notes`)
      .then((response) => (response.ok ? response.json() as Promise<Notes> : Promise.reject(new Error(String(response.status)))))
      .then((body) => { if (!gone) setRead(body); })
      .catch(() => { if (!gone) setFailed(true); });
    return () => { gone = true; };
  }, [id]);

  if (failed) return <p className="catalog-release-notes__none">The release notes could not be read.</p>;
  if (!read) return <p className="catalog-release-notes__none" aria-live="polite">Reading the release notes…</p>;
  if (!read.url) return <p className="catalog-release-notes__none">The catalog links no release notes for this app.</p>;
  const label = `Release notes for ${read.version ?? version ?? "this version"}`;
  return (
    <div className="catalog-release-notes">
      <p className="catalog-release-notes__head">
        <a href={read.url} target="_blank" rel="noreferrer">{label}</a>
        {read.publishedAt && <span className="catalog-release-notes__date"> · published {new Date(read.publishedAt).toLocaleDateString()}</span>}
      </p>
      {read.notes
        ? <pre className="catalog-release-notes__text" tabIndex={0} aria-label={label}>{read.notes}</pre>
        : read.error ? <p className="catalog-release-notes__none">{read.error}; the link above has them.</p> : null}
    </div>
  );
}
