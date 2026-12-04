import { useCallback, useEffect, useState } from "react";
import { RelativeTime, StatusChip, type Status } from "../../ui";
import "./family.css";

/*
 * The family status page (M63): opened from a link the owner shares, with no sign-in and none of the
 * console around it. The key is after `#` in the address, which the browser never sends, and goes
 * to the server in a header (server/family-status.mjs). It reads again every minute while it is in
 * front, so a phone left on it stays right.
 */

export type FamilyAppState = "up" | "trouble" | "down" | "off";
export interface FamilyApp { name: string; state: FamilyAppState; uptime: { day: number | null; week: number | null } }
export interface FamilyPage { title: string; checkedAt: string | null; read: boolean; apps: FamilyApp[] }

const stateWords: Record<FamilyAppState, { status: Status; label: string }> = {
  up: { status: "good", label: "Working" },
  trouble: { status: "warning", label: "Having trouble" },
  down: { status: "danger", label: "Not working" },
  off: { status: "neutral", label: "Turned off" },
};

const appsWord = (count: number) => (count === 1 ? "1 app is" : `${count} apps are`);

/** The page's one line: the worst news first, in a sentence anyone in the house can read. */
export function familyVerdict(page: FamilyPage): { status: Status; label: string } {
  if (!page.read) return { status: "unknown", label: "Could not check the apps just now" };
  if (page.apps.length === 0) return { status: "neutral", label: "No apps to show" };
  const down = page.apps.filter((app) => app.state === "down").length;
  const trouble = page.apps.filter((app) => app.state === "trouble").length;
  if (down) return { status: "danger", label: `${appsWord(down)} not working` };
  if (trouble) return { status: "warning", label: `${appsWord(trouble)} having trouble` };
  return { status: "good", label: "Everything is working" };
}

function weekWords(app: FamilyApp): string {
  if (app.state === "off") return "Off on purpose";
  if (app.uptime.week === null) return "No record yet";
  return `Working ${app.uptime.week}% of the last week`;
}

/** The list of apps, as the page and the owner's preview in Settings both draw it. */
export function FamilyAppList({ apps }: { apps: FamilyApp[] }) {
  return (
    <ul className="family-apps">
      {apps.map((app) => (
        <li key={app.name} className="family-app" data-state={app.state}>
          <span className="family-app__name">{app.name}</span>
          <StatusChip status={stateWords[app.state].status}>{stateWords[app.state].label}</StatusChip>
          <span className="family-app__week">{weekWords(app)}</span>
        </li>
      ))}
    </ul>
  );
}

type Trouble = "no-key" | "gone" | "busy" | "unreachable";

const troubleWords: Record<Trouble, { title: string; detail: string }> = {
  "no-key": { title: "This page needs its whole link", detail: "Open the link exactly as it was sent to you, including everything after the # sign." },
  gone: { title: "This link no longer works", detail: "Ask whoever looks after the server for the new one." },
  busy: { title: "Too many looks from here", detail: "It will try again in a minute." },
  unreachable: { title: "The server is not answering", detail: "It may be off or restarting, or this device may not be able to reach it from where it is. It will try again in a minute." },
};

/** The key from the address: everything after `#`, as the owner's link gives it. */
function keyFromAddress(): string | null {
  const key = window.location.hash.replace(/^#/, "").trim();
  return /^[A-Za-z0-9_-]{20,200}$/.test(key) ? key : null;
}

export default function FamilyStatusPage() {
  const [page, setPage] = useState<FamilyPage | null>(null);
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const look = useCallback(async () => {
    const key = keyFromAddress();
    if (!key) { setTrouble("no-key"); return; }
    try {
      const response = await fetch("/api/v1/family-status", { headers: { "X-BoxPilot-Status-Key": key }, cache: "no-store", credentials: "omit" });
      if (response.status === 404) { setTrouble("gone"); setPage(null); return; }
      if (response.status === 429) { setTrouble("busy"); return; }
      if (!response.ok) { setTrouble("unreachable"); return; }
      const body = await response.json() as FamilyPage;
      setPage({ title: String(body.title ?? ""), checkedAt: body.checkedAt ?? null, read: body.read === true, apps: Array.isArray(body.apps) ? body.apps.filter((app) => app && typeof app.name === "string" && app.state in stateWords) : [] });
      setTrouble(null);
    } catch {
      setTrouble("unreachable");
    } finally {
      setNow(Date.now());
    }
  }, []);

  useEffect(() => {
    void look();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void look(); }, 60_000);
    const onShow = () => { if (document.visibilityState === "visible") void look(); };
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("hashchange", onShow);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", onShow); window.removeEventListener("hashchange", onShow); };
  }, [look]);

  useEffect(() => { document.title = page?.title || "Status"; }, [page?.title]);

  const verdict = page ? familyVerdict(page) : null;
  return (
    <main className="family-page">
      <header className="family-head">
        <h1 className="family-title">{page?.title || "Status"}</h1>
        {verdict && <p className="family-verdict ui-marked" data-status={verdict.status} aria-live="polite"><span className="ui-mark" aria-hidden="true" />{verdict.label}</p>}
      </header>
      {trouble && (
        <section className="family-trouble" role={page ? "status" : "alert"}>
          <h2>{troubleWords[trouble].title}</h2>
          <p>{troubleWords[trouble].detail}</p>
          {page && <p>What follows is from the last time it answered.</p>}
        </section>
      )}
      {page && !page.read && <p className="family-quiet">The server is on, but it could not read its apps just now. It tries again by itself.</p>}
      {page && page.apps.length > 0 && <FamilyAppList apps={page.apps} />}
      {page && (
        <p className="family-quiet family-foot">
          Checked <RelativeTime at={page.checkedAt} now={now} fallback="not yet" />. This page checks again every minute.
        </p>
      )}
      {!page && !trouble && <p className="family-quiet">Checking…</p>}
    </main>
  );
}
