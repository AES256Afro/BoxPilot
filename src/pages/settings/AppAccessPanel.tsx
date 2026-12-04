import { useCallback, useEffect, useState } from "react";
import { Button, Checkbox, EmptyState, Notice, Panel, Segmented, type SegmentedOption } from "../../ui";

/**
 * Settings → People → Who uses which app (M63; owner only). One rule per app, read twice: Home
 * shows each person only the apps that are theirs, and "Sign in with BoxPilot" turns away anyone
 * the rule leaves out of the sign-in clients tied to that app (server/app-access.mjs).
 */
interface Rule { people: string[] | null; clients: string[] }
interface Person { id: string; username: string; role: string }
interface Client { id: string; name: string }
interface AccessView { rules: Record<string, Rule>; people: Person[]; clients: Client[] }
interface InstalledApp { id: string; name: string }
interface Draft { appId: string; everyone: boolean; people: string[]; clients: string[] }

async function json<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

const whoOptions: Array<SegmentedOption<"everyone" | "chosen">> = [{ value: "everyone", label: "Everyone" }, { value: "chosen", label: "Chosen people" }];

/** The rule in a few words, as the row says it. */
export function ruleWords(rule: Rule | undefined, people: Person[]): string {
  if (!rule || rule.people === null) return "Everyone";
  const names = rule.people.map((id) => people.find((person) => person.id === id)?.username).filter((name): name is string => Boolean(name));
  return names.length ? `Owners and ${names.join(", ")}` : "Owners only";
}

export default function AppAccessPanel({ csrfToken }: { csrfToken: string }) {
  const [view, setView] = useState<AccessView | null>(null);
  const [apps, setApps] = useState<InstalledApp[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [access, catalog] = await Promise.all([
        json<AccessView>(await fetch("/api/v1/settings/app-access")),
        json<{ applications?: Array<{ manifest?: { id?: string; name?: string }; live?: { installed?: boolean } | null }> }>(await fetch("/api/v1/catalog?view=summary")),
      ]);
      setView({ rules: access.rules ?? {}, people: Array.isArray(access.people) ? access.people : [], clients: Array.isArray(access.clients) ? access.clients : [] });
      setApps((catalog.applications ?? []).filter((entry) => entry.live?.installed && entry.manifest?.id)
        .map((entry) => ({ id: entry.manifest!.id!, name: entry.manifest!.name ?? entry.manifest!.id! }))
        .sort((left, right) => left.name.localeCompare(right.name)));
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not read who uses which app"); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const others = (view?.people ?? []).filter((person) => person.role !== "owner" && person.role !== "disabled");

  const edit = (app: InstalledApp) => {
    const rule = view?.rules[app.id];
    setMessage(null); setError(null);
    setDraft({ appId: app.id, everyone: !rule || rule.people === null, people: rule?.people ?? [], clients: rule?.clients ?? [] });
  };

  const save = async (app: InstalledApp) => {
    if (!draft) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      const body = await json<{ rules: Record<string, Rule> }>(await fetch("/api/v1/settings/app-access", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken },
        body: JSON.stringify({ appId: app.id, people: draft.everyone ? null : draft.people, clients: draft.clients }),
      }));
      setView((current) => (current ? { ...current, rules: body.rules ?? {} } : current));
      setDraft(null);
      setMessage(`Saved who uses ${app.name}.`);
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not save"); } finally { setBusy(false); }
  };

  const flip = (list: string[], id: string, on: boolean) => (on ? [...new Set([...list, id])] : list.filter((entry) => entry !== id));

  return (
    <Panel title="Who uses which app" meta="each person's Home, and who may sign in with BoxPilot" padded className="settings-panel settings-panel--wide">
      <p className="settings-quiet">Home shows each person the apps that are theirs. An app that signs in with BoxPilot also turns away anyone left out, once you tie its sign-in client to it here. Owners use every app. Someone who reaches an app's own address can still use the app's own accounts.</p>
      {error && <Notice tone="danger" live title="That did not work">{error}</Notice>}
      {message && <Notice tone="success" live>{message}</Notice>}
      {view && apps && apps.length === 0 && <EmptyState title="No apps installed yet">Install an app under Apps, then choose who uses it here.</EmptyState>}
      {view && apps && apps.length > 0 && (
        <ul className="settings-rows" aria-label="Apps and who uses them">
          {apps.map((app) => {
            const rule = view.rules[app.id];
            const tied = (rule?.clients ?? []).map((id) => view.clients.find((client) => client.id === id)?.name).filter(Boolean);
            const open = draft?.appId === app.id;
            return (
              <li key={app.id} className="settings-row">
                <div className="settings-row__main">
                  <strong className="settings-row__title">{app.name}</strong>
                  <span className="settings-quiet">{ruleWords(rule, view.people)}{tied.length ? ` · signs in through ${tied.join(", ")}` : ""}</span>
                </div>
                {!open && <div className="settings-actions"><Button variant="ghost" disabled={busy} onClick={() => edit(app)} aria-label={`Change who uses ${app.name}`}>Change</Button></div>}
                {open && draft && (
                  <form className="settings-form settings-sub settings-row__edit" aria-label={`Who uses ${app.name}`} onSubmit={(event) => { event.preventDefault(); void save(app); }}>
                    <Segmented label={`Who uses ${app.name}`} value={draft.everyone ? "everyone" : "chosen"} options={whoOptions} onChange={(next) => setDraft({ ...draft, everyone: next === "everyone" })} />
                    {!draft.everyone && (others.length
                      ? <div className="settings-grid-form">{others.map((person) => <Checkbox key={person.id} label={person.username} description={person.role} checked={draft.people.includes(person.id)} onChange={(on) => setDraft({ ...draft, people: flip(draft.people, person.id, on) })} />)}</div>
                      : <p className="settings-quiet">Nobody but owners has an account yet: add people above.</p>)}
                    {view.clients.length > 0 && (
                      <fieldset className="settings-fieldset">
                        <legend className="settings-sub__title">Its sign-in client</legend>
                        <div className="settings-grid-form">{view.clients.map((client) => <Checkbox key={client.id} label={client.name} checked={draft.clients.includes(client.id)} onChange={(on) => setDraft({ ...draft, clients: flip(draft.clients, client.id, on) })} />)}</div>
                      </fieldset>
                    )}
                    <div className="settings-actions">
                      <Button variant="primary" type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
                      <Button variant="ghost" disabled={busy} onClick={() => setDraft(null)}>Cancel</Button>
                    </div>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}
