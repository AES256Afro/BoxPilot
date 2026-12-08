import { useCallback, useEffect, useState } from "react";
import { passwordAsked, passwordAskedWords, useOwnerPassword } from "../../ownerPassword";
import { tooShort } from "../../passwordRule";
import { Button, Checkbox, CopyButton, Field, Notice, Panel, RelativeTime, SecretInput, Segmented, TextInput, type SegmentedOption } from "../../ui";
import { FamilyAppList, type FamilyPage } from "../family/FamilyStatusPage";

/**
 * Settings → People → Family status page (M63; owner only): a page anyone with its link can open
 * without signing in, saying whether each chosen app is working. The link's key is shown once, as
 * it is made: the server keeps only its digest (server/family-status.mjs).
 */
interface OwnerView {
  link: { createdAt: string | null } | null;
  title: string;
  apps: string[] | null;
  installed: Array<{ id: string; name: string }>;
  preview: FamilyPage;
}

async function json<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw Object.assign(new Error(body.error ?? `Request failed (${response.status})`), { response, body });
  return body;
}

const showOptions: Array<SegmentedOption<"all" | "chosen">> = [{ value: "all", label: "Every app" }, { value: "chosen", label: "Apps I choose" }];

export default function FamilyStatusPanel({ csrfToken }: { csrfToken: string }) {
  const [view, setView] = useState<OwnerView | null>(null);
  const [title, setTitle] = useState("");
  const [show, setShow] = useState<"all" | "chosen">("all");
  const [chosen, setChosen] = useState<string[]>([]);
  const [password, setPassword] = useState("");
  const [madeUrl, setMadeUrl] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const owner = useOwnerPassword();
  const passwordReady = owner.free || !tooShort(password);
  const headers = { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken };

  const take = useCallback((next: OwnerView) => {
    setView(next);
    setTitle(next.title);
    setShow(next.apps ? "chosen" : "all");
    setChosen(next.apps ?? []);
  }, []);

  useEffect(() => {
    void (async () => {
      try { take(await json<OwnerView>(await fetch("/api/v1/settings/family-status"))); } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not load the family page"); }
    })();
  }, [take]);

  const save = async () => {
    setBusy(true); setError(null); setMessage(null);
    try {
      take(await json<OwnerView>(await fetch("/api/v1/settings/family-status", { method: "PUT", headers, body: JSON.stringify({ title, apps: show === "all" ? null : chosen }) })));
      setMessage(view?.link ? "Saved. The link shows this from now on." : "Saved.");
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not save"); } finally { setBusy(false); }
  };

  const makeLink = async () => {
    setBusy(true); setError(null); setMessage(null);
    try {
      const response = await fetch("/api/v1/settings/family-status/link", { method: "POST", headers, body: JSON.stringify(owner.free ? {} : { password }) });
      const body = await response.json().catch(() => ({})) as OwnerView & { key?: string; error?: string; code?: string };
      // Sent without the password, inside a window that has since ended: the field shows, to send it again.
      if (owner.free && passwordAsked(response, body)) { owner.refused(); return; }
      if (!response.ok || typeof body.key !== "string") throw new Error(body.error ?? `Request failed (${response.status})`);
      take(body);
      setPassword("");
      setMadeUrl(`${window.location.origin}/status#${body.key}`);
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not make the link"); } finally { setBusy(false); }
  };

  const removeLink = async () => {
    setBusy(true); setError(null); setMessage(null);
    try {
      take(await json<OwnerView>(await fetch("/api/v1/settings/family-status/link", { method: "DELETE", headers: { "X-BoxPilot-CSRF": csrfToken } })));
      setMadeUrl(null);
      setMessage("The link is off. Anyone who had it now sees that it no longer works.");
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not turn the link off"); } finally { setBusy(false); }
  };

  const toggle = (id: string, on: boolean) => setChosen((current) => (on ? [...new Set([...current, id])] : current.filter((entry) => entry !== id)));

  return (
    <Panel
      title="Family status page"
      count={view ? (view.link ? { status: "good", label: "link on" } : { status: "neutral", label: "off" }) : undefined}
      meta="whether your apps are working, for anyone with the link"
      padded
      className="settings-panel settings-panel--wide"
    >
      <p className="settings-quiet">A page the people in your house can open without signing in: each app you choose, whether it is working, and how much of the last week it was. It shows no addresses, versions or settings.</p>
      {error && <Notice tone="danger" live title="That did not work">{error}</Notice>}
      {message && <Notice tone="success" live>{message}</Notice>}
      {madeUrl && (
        <Notice tone="success" live title="Copy the link now" action={<CopyButton value={madeUrl} label="Copy link" name="the family status link" />}>
          <code className="settings-id">{madeUrl}</code> BoxPilot keeps only a fingerprint of it, so it cannot show it again. Making a new link shows a new one and stops this one working.
        </Notice>
      )}
      {view && (
        <>
          <form className="settings-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
            <Field label="Title" hint="At the top of the page. Up to 60 characters.">
              <TextInput value={title} maxLength={60} onValueChange={setTitle} />
            </Field>
            <Segmented label="Which apps the page shows" value={show} options={showOptions} onChange={(next) => setShow(next)} />
            {show === "chosen" && (
              view.installed.length ? (
                <div className="settings-grid-form">
                  {view.installed.map((app) => <Checkbox key={app.id} label={app.name} checked={chosen.includes(app.id)} onChange={(on) => toggle(app.id, on)} />)}
                </div>
              ) : <p className="settings-quiet">No apps are installed yet.</p>
            )}
            <div className="settings-actions"><Button type="submit" disabled={busy}>{busy ? "Saving…" : "Save"}</Button></div>
          </form>

          <div className="settings-sub">
            <div className="settings-sub__head"><h3 className="settings-sub__title">The link</h3></div>
            <p className="settings-quiet">
              {view.link ? <>A link is on, made <RelativeTime at={view.link.createdAt} now={Date.now()} fallback="some time ago" />. A new one stops it working.</> : "No link is on, so nobody can open the page."}
            </p>
            <form className="settings-form" onSubmit={(event) => { event.preventDefault(); if (passwordReady) void makeLink(); }}>
              {!owner.free && (
                <Field label="Owner password" hint={owner.asked ? passwordAskedWords : "Making a link asks for it: the page needs no sign-in."}>
                  <SecretInput autoComplete="current-password" value={password} onValueChange={setPassword} />
                </Field>
              )}
              <div className="settings-actions">
                <Button variant="primary" type="submit" disabled={busy || !passwordReady}>{view.link ? "Make a new link" : "Make the link"}</Button>
                {view.link && <Button disabled={busy} onClick={() => void removeLink()}>Turn off</Button>}
              </div>
              {owner.free && <p className="settings-quiet">{owner.note}</p>}
            </form>
          </div>

          <div className="settings-sub">
            <div className="settings-sub__head"><h3 className="settings-sub__title">What the page shows now</h3></div>
            {view.preview.apps.length ? <FamilyAppList apps={view.preview.apps} /> : <p className="settings-quiet">{view.preview.read ? "No apps to show." : "The apps could not be read just now."}</p>}
          </div>
        </>
      )}
    </Panel>
  );
}
