import { useCallback, useEffect, useRef, useState } from "react";
import { Button, CopyButton, Field, Notice, Panel, SecretInput, Select, Sheet, Table, Tag, TextInput, type TableColumn } from "../../ui";
import { passwordAsked, passwordAskedWords, useOwnerPassword, useSessionFacts, type OwnerPassword } from "../../ownerPassword";
import { passwordRule, tooShort } from "../../passwordRule";

/**
 * People (M5.4): owners add operators and viewers, change roles, disable accounts, and set a new
 * password for someone who forgot theirs. Owner-only. Each change asks for the owner's password,
 * unless one typed a moment ago still stands (ownerPassword.tsx).
 */

interface Person { id: string; username: string; role: "owner" | "operator" | "viewer" | "disabled"; createdAt: string }

const roleHelp: Record<string, string> = {
  owner: "Everything, including settings, people, and high-risk approvals.",
  operator: "Runs backups, updates, installs and single firewall rules; cannot turn the firewall off, erase or restore, or change settings and people.",
  viewer: "Read-only: every page, no changes.",
};

const roles = [{ value: "owner", label: "owner" }, { value: "operator", label: "operator" }, { value: "viewer", label: "viewer" }];

const nobody = { username: "", newPassword: "", role: "operator", password: "" };

export default function PeoplePanel({ csrfToken }: { csrfToken: string }) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState(nobody);
  const edit = (change: Partial<typeof nobody>) => setForm((current) => ({ ...current, ...change }));
  const [busy, setBusy] = useState(false);
  const owner = useOwnerPassword();
  const { accountId } = useSessionFacts();
  // Whose password is being set anew, and what was said once it was.
  const [resetting, setResetting] = useState<Person | null>(null);
  const [resetDone, setResetDone] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/v1/people");
      if (!response.ok) throw new Error("People are unavailable");
      const body = (await response.json()) as { people?: Person[] };
      setPeople(Array.isArray(body.people) ? body.people : []);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "People are unavailable");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const headers = { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken };
  // Where a refusal is said: beside the form that asked. Adding someone is at the foot of the panel,
  // and its "user name taken" used to appear above the table, out of sight; its success said nothing.
  const [errorAt, setErrorAt] = useState<"list" | "confirm" | "add">("list");
  const [added, setAdded] = useState<string | null>(null);
  // Where the new person signs in: every address BoxPilot answers on (the Network page's own
  // answer), to hand over with the password. Nice to have: a failed read shows none.
  const [addresses, setAddresses] = useState<Array<{ label: string; url: string }>>([]);
  const readAddresses = () => {
    fetch("/api/v1/network/reachability").then((response) => (response.ok ? response.json() : null)).then((body: { ways?: unknown } | null) => {
      const ways = Array.isArray(body?.ways) ? body.ways as Array<{ label?: unknown; url?: unknown }> : [];
      setAddresses(ways.flatMap((way) => (typeof way?.url === "string" && /^https?:\/\//.test(way.url) ? [{ label: typeof way.label === "string" ? way.label : "", url: way.url }] : [])).slice(0, 6));
    }).catch(() => setAddresses([]));
  };
  const call = async (method: string, url: string, body: unknown, at: "confirm" | "add") => {
    setBusy(true); setError(null); setAdded(null); setResetDone(null); setErrorAt(at);
    try {
      // Inside the window a password already opened, none is sent.
      const sent = owner.free ? Object.fromEntries(Object.entries(body as Record<string, unknown>).filter(([name]) => name !== "password")) : body;
      const response = await fetch(url, { method, headers, body: JSON.stringify(sent) });
      const payload = (await response.json().catch(() => ({}))) as { error?: string; code?: string };
      // The window ended since: the password field shows, and the same change is sent again with it.
      if (owner.free && passwordAsked(response, payload)) { owner.refused(); return false; }
      if (!response.ok) throw new Error(payload.error ?? `Request failed (${response.status})`);
      await load();
      return true;
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "Request failed");
      return false;
    } finally {
      setBusy(false);
    }
  };

  /**
   * Changing someone's role or disabling them needs the owner's password. That used to come from
   * window.prompt, which shows the password in clear text in a native dialog and freezes every
   * script on the page while it is open. The same masked field the rest of the product uses,
   * inline, instead.
   */
  // "enable": a disabled account given a role again (PUT, as a role change is), as disabling promises.
  const [pending, setPending] = useState<{ id: string; username: string; kind: "role" | "disable" | "enable"; role?: string; password: string } | null>(null);
  // What asked for the confirmation, so Cancel puts focus back there rather than on the page's body.
  const askedFrom = useRef<HTMLElement | null>(null);
  const ask = (next: NonNullable<typeof pending>) => { askedFrom.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setPending(next); };
  const cancelPending = () => { setPending(null); setError(null); window.requestAnimationFrame(() => { if (askedFrom.current?.isConnected) askedFrom.current.focus(); }); };

  const confirmPending = async () => {
    if (!pending || (!owner.free && !pending.password)) return;
    const done = pending.kind === "role" || pending.kind === "enable"
      ? await call("PUT", `/api/v1/people/${pending.id}`, { role: pending.role, password: pending.password }, "confirm")
      : await call("DELETE", `/api/v1/people/${pending.id}`, { password: pending.password }, "confirm");
    // Only the one that was confirmed: the role menus stay on while it is saved, and a role chosen for
    // someone else in the meantime is asked about next, not dropped.
    if (done) setPending((current) => (current && (current.id !== pending.id || current.kind !== pending.kind || current.role !== pending.role) ? current : null));
  };

  const addPerson = async () => {
    if (!(await call("POST", "/api/v1/people", form, "add"))) return;
    // The fields stay on while it is saved, so the next person may be half typed by now: only what is
    // still the last one's is emptied, and the role is left as it was seen, not raised to operator.
    setForm((current) => {
      const next = current.username !== form.username || current.newPassword !== form.newPassword || current.role !== form.role;
      return {
        username: current.username === form.username ? "" : current.username,
        newPassword: current.newPassword === form.newPassword ? "" : current.newPassword,
        role: next ? current.role : nobody.role,
        password: current.password === form.password ? "" : current.password,
      };
    });
    setAdded(`${form.username} can sign in now, as ${becomes(form.role)}, with the password you set.`);
    readAddresses();
  };

  const list = people ?? [];
  const active = list.filter((person) => person.role !== "disabled");
  const counts = { owner: active.filter((person) => person.role === "owner").length, operator: active.filter((person) => person.role === "operator").length, viewer: active.filter((person) => person.role === "viewer").length };
  // "an operator", "an owner", "a viewer": the confirmation used to ask to make someone "a operator".
  const becomes = (role?: string) => (/^[aeiou]/.test(role ?? "") ? `an ${role}` : `a ${role}`);
  const columns: Array<TableColumn<Person>> = [
    { id: "user", header: "User", sortValue: (person) => person.username, cell: (person) => <code className="settings-user">{person.username}</code> },
    {
      id: "role", header: "Role", sortValue: (person) => person.role, cell: (person) => person.role === "disabled"
        ? <Tag>disabled</Tag>
        : <Select aria-label={`Role for ${person.username}`} options={roles} className="settings-role"
            value={pending?.id === person.id && pending.kind === "role" ? pending.role : person.role}
            onValueChange={(role) => ask({ id: person.id, username: person.username, kind: "role", role, password: "" })} />,
    },
    { id: "since", header: "Since", hideOnPhone: true, sortValue: (person) => person.createdAt, cell: (person) => new Date(person.createdAt).toLocaleDateString() },
    {
      id: "action", header: <span className="ui-visually-hidden">Actions</span>, label: "Actions", className: "settings-cell-action", cell: (person) => person.role !== "disabled"
        ? <span className="settings-actions">
            {person.id !== accountId && <Button variant="ghost" disabled={busy} aria-label={`Set a new password for ${person.username}`} onClick={() => { setResetDone(null); setResetting(person); }}>Set a new password…</Button>}
            <Button variant="ghost" className="settings-danger" disabled={busy} onClick={() => ask({ id: person.id, username: person.username, kind: "disable", password: "" })}>Disable</Button>
          </span>
        : <Button variant="ghost" disabled={busy} aria-label={`Re-enable ${person.username}`} onClick={() => ask({ id: person.id, username: person.username, kind: "enable", role: "viewer", password: "" })}>Re-enable</Button>,
    },
  ];

  return (
    <Panel
      title="People"
      count={people ? list.length : undefined}
      meta={people ? <><b>{counts.owner}</b> owner{counts.owner === 1 ? "" : "s"} · <b>{counts.operator}</b> operator{counts.operator === 1 ? "" : "s"} · <b>{counts.viewer}</b> viewer{counts.viewer === 1 ? "" : "s"}</> : undefined}
      footer="Accounts are disabled rather than deleted, so their history stays attributable."
      className="settings-panel settings-panel--wide"
    >
      {error && errorAt === "list" && <div className="settings-body"><Notice tone="danger" live>{error}</Notice></div>}
      {resetDone && <div className="settings-body"><Notice tone="success" live onDismiss={() => setResetDone(null)}>{resetDone}</Notice></div>}
      {resetting && <NewPasswordSheet person={resetting} csrfToken={csrfToken} owner={owner} onClose={() => setResetting(null)} onDone={(said) => { setResetting(null); setResetDone(said); }} />}
      <Table caption="Accounts on this server" columns={columns} rows={list} rowKey={(person) => person.id} rowStatus={(person) => (person.role === "disabled" ? "neutral" : undefined)} empty={people === null ? "Reading…" : "No accounts."} />
      {pending && (
        <form className="settings-body settings-confirm" onSubmit={(event) => { event.preventDefault(); void confirmPending(); }}>
          <p className="settings-confirm__what">{pending.kind === "role" ? <>Make <strong>{pending.username}</strong> {becomes(pending.role)}?</>
            : pending.kind === "enable" ? <>Re-enable <strong>{pending.username}</strong>? They can sign in again, in the role chosen here.</>
              : <>Disable <strong>{pending.username}</strong>? They keep their history and can be re-enabled.</>}</p>
          <div className="settings-form settings-form--row">
            {pending.kind === "enable" && (
              <Field label="Role when re-enabled" hint={roleHelp[pending.role ?? "viewer"]}>
                <Select options={[roles[2], roles[1], roles[0]]} value={pending.role ?? "viewer"} onValueChange={(role) => setPending({ ...pending, role })} />
              </Field>
            )}
            {owner.free
              ? <p className="settings-quiet">{owner.note}</p>
              : (
                <Field label="Your password, to confirm this change" hint={owner.asked ? passwordAskedWords : undefined}>
                  <SecretInput autoComplete="current-password" value={pending.password} onValueChange={(password) => setPending({ ...pending, password })} autoFocus />
                </Field>
              )}
            <div className="settings-actions">
              <Button variant="primary" type="submit" disabled={busy || (!owner.free && !pending.password)}>{pending.kind === "role" ? `Make ${pending.username} ${becomes(pending.role)}` : pending.kind === "enable" ? `Re-enable ${pending.username} as ${becomes(pending.role)}` : `Disable ${pending.username}`}</Button>
              <Button variant="ghost" onClick={cancelPending}>Cancel</Button>
            </div>
          </div>
          {error && errorAt === "confirm" && <Notice tone="danger" live>{error}</Notice>}
        </form>
      )}
      <form className="settings-body settings-add" aria-label="Add a person" onSubmit={(event) => { event.preventDefault(); void addPerson(); }}>
        <h3 className="settings-sub__title">Add a person</h3>
        <div className="settings-grid-form">
          <Field label="New user name" hint="Lower case, digits, dot, dash or underscore.">
            <TextInput mono autoComplete="off" spellCheck={false} autoCapitalize="off" value={form.username} onValueChange={(username) => edit({ username })} required pattern="[a-z0-9][a-z0-9._-]{1,31}" />
          </Field>
          <Field label="New account password" hint={`Theirs: ${passwordRule.min} characters or more.`}>
            <SecretInput autoComplete="new-password" value={form.newPassword} onValueChange={(newPassword) => edit({ newPassword })} minLength={passwordRule.min} maxLength={passwordRule.max} required />
          </Field>
          <Field label="New account role" hint={roleHelp[form.role]}>
            <Select options={[roles[1], roles[2], roles[0]]} value={form.role} onValueChange={(role) => edit({ role })} />
          </Field>
          {!owner.free && (
            <Field label="Your owner password" hint={owner.asked ? passwordAskedWords : undefined}>
              <SecretInput autoComplete="current-password" value={form.password} onValueChange={(password) => edit({ password })} required />
            </Field>
          )}
        </div>
        {owner.free && <p className="settings-quiet">{owner.note}</p>}
        <div className="settings-actions"><Button type="submit" busy={busy}>Add person</Button></div>
        {error && errorAt === "add" && <Notice tone="danger" live>{error}</Notice>}
        {added && <Notice tone="success" live onDismiss={() => setAdded(null)}>{added}</Notice>}
        {added && addresses.length > 0 && (
          <div className="settings-handover" role="group" aria-label="Where they sign in">
            <h4 className="settings-sub__title">Give them the address</h4>
            <ul className="settings-handover__list">
              {addresses.map((way) => (
                <li key={way.url}><code>{way.url}</code>{way.label ? <span className="settings-handover__label">{way.label}</span> : null}<CopyButton value={way.url} name={way.label || way.url} /></li>
              ))}
            </ul>
          </div>
        )}
      </form>
    </Panel>
  );
}

/**
 * A new password for someone who forgot theirs: typed twice, as long as passwordRule says. Their
 * sessions end with the old one, and the notice says how many.
 */
function NewPasswordSheet({ person, csrfToken, owner, onClose, onDone }: { person: Person; csrfToken: string; owner: OwnerPassword; onClose: () => void; onDone: (said: string) => void }) {
  const [newPassword, setNewPassword] = useState("");
  const [again, setAgain] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const short = newPassword.length > 0 && tooShort(newPassword);
  const differs = again.length > 0 && again !== newPassword;
  const ready = !tooShort(newPassword) && again === newPassword && (owner.free || password.length > 0) && !saving;
  const save = async () => {
    if (!ready) return;
    setSaving(true); setProblem(null);
    try {
      const response = await fetch(`/api/v1/people/${encodeURIComponent(person.id)}/password`, { method: "POST", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ newPassword, ...(owner.free ? {} : { password }) }) });
      const body = (await response.json().catch(() => ({}))) as { account?: { username?: string }; sessionsEnded?: number; error?: string; code?: string };
      if (owner.free && passwordAsked(response, body)) { owner.refused(); return; }
      if (!response.ok) throw new Error(body.error ?? `The password could not be set (${response.status})`);
      const ended = typeof body.sessionsEnded === "number" ? body.sessionsEnded : 0;
      onDone(`${body.account?.username ?? person.username} has a new password and was signed out everywhere (${ended} ${ended === 1 ? "session" : "sessions"}).`);
    } catch (requestError) {
      setProblem(requestError instanceof Error ? requestError.message : "The password could not be set");
    } finally {
      setSaving(false);
    }
  };
  return (
    <Sheet kicker={person.username} title="Set a new password" side="center" size="sm" onClose={onClose} onSubmit={() => void save()} footer={<>
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" type="submit" disabled={!ready} busy={saving}>Set the password</Button>
    </>}>
      <div className="settings-form">
        <p className="settings-quiet">{person.username} signs in with it from now on, and is signed out everywhere. Tell them the new one yourself: BoxPilot does not send it.</p>
        <Field label="New password" hint={`${passwordRule.min} characters or more.`} error={short ? `At least ${passwordRule.min} characters.` : undefined}>
          <SecretInput autoComplete="new-password" value={newPassword} onValueChange={setNewPassword} />
        </Field>
        <Field label="New password, again" error={differs ? "The two do not match." : undefined}>
          <SecretInput autoComplete="new-password" value={again} onValueChange={setAgain} />
        </Field>
        {owner.free
          ? <p className="settings-quiet">{owner.note}</p>
          : (
            <Field label="Your owner password" hint={owner.asked ? passwordAskedWords : "Setting someone's password asks for yours."}>
              <SecretInput autoComplete="current-password" value={password} onValueChange={setPassword} />
            </Field>
          )}
        {problem && <Notice tone="danger" live title="Not changed">{problem}</Notice>}
      </div>
    </Sheet>
  );
}
