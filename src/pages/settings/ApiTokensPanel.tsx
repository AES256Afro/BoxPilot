import { useEffect, useState } from "react";
import { passwordAsked, passwordAskedWords, useOwnerPassword } from "../../ownerPassword";
import { tooShort } from "../../passwordRule";
import { Button, CopyButton, Facts, Field, Notice, Panel, RelativeTime, SecretInput, TextInput } from "../../ui";

/**
 * Settings → Credentials → API tokens (M64; owner only): read-only keys for a script, a dashboard
 * or Prometheus. A token opens the read API (docs/READ-API.md) and nothing else. It is shown once,
 * as it is made: the server keeps only its digest (server/api-tokens.mjs).
 */
interface ApiToken { id: string; name: string; createdAt: string; lastUsedAt: string | null; works?: boolean }

async function json<T>(response: Response): Promise<T> {
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

export default function ApiTokensPanel({ csrfToken }: { csrfToken: string }) {
  const [tokens, setTokens] = useState<ApiToken[] | null>(null);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [made, setMade] = useState<{ name: string; secret: string } | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const owner = useOwnerPassword();
  const ready = name.trim().length > 0 && (owner.free || !tooShort(password));
  const headers = { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken };

  useEffect(() => {
    void (async () => {
      try { setTokens((await json<{ tokens: ApiToken[] }>(await fetch("/api/v1/settings/api-tokens"))).tokens); } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not read the tokens"); }
    })();
  }, []);

  const make = async () => {
    setBusy(true); setError(null); setMessage(null);
    try {
      const response = await fetch("/api/v1/settings/api-tokens", { method: "POST", headers, body: JSON.stringify(owner.free ? { name } : { name, password }) });
      const body = await response.json().catch(() => ({})) as { secret?: string; tokens?: ApiToken[]; token?: ApiToken; error?: string; code?: string };
      if (owner.free && passwordAsked(response, body)) { owner.refused(); return; }
      if (!response.ok || typeof body.secret !== "string") throw new Error(body.error ?? `Request failed (${response.status})`);
      setTokens(body.tokens ?? []);
      setMade({ name: body.token?.name ?? name.trim(), secret: body.secret });
      setName(""); setPassword("");
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not make the token"); } finally { setBusy(false); }
  };

  const revoke = async (token: ApiToken) => {
    setBusy(true); setError(null); setMessage(null);
    try {
      setTokens((await json<{ tokens: ApiToken[] }>(await fetch(`/api/v1/settings/api-tokens/${encodeURIComponent(token.id)}`, { method: "DELETE", headers: { "X-BoxPilot-CSRF": csrfToken } }))).tokens);
      if (made?.name === token.name) setMade(null);
      setMessage(`${token.name} is revoked. Anything still using it now gets 401.`);
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Could not revoke the token"); } finally { setBusy(false); }
  };

  return (
    <Panel title="API tokens" count={tokens ? tokens.length : undefined} meta="read-only keys for scripts, dashboards and Prometheus" padded className="settings-panel settings-panel--wide">
      <p className="settings-quiet">
        A token reads the server's figures (status, apps, drives) and <code>/metrics</code>, and nothing else: it cannot start a job or change a setting.
        Send it as <code>Authorization: Bearer bp_…</code>. The routes are in <code>docs/READ-API.md</code>.
      </p>
      {error && <Notice tone="danger" live title="That did not work">{error}</Notice>}
      {message && <Notice tone="success" live>{message}</Notice>}
      {made && (
        <Notice tone="success" live title={`Copy ${made.name} now`} action={<CopyButton value={made.secret} label="Copy token" name={`the ${made.name} token`} />}>
          <code className="settings-id">{made.secret}</code> BoxPilot keeps only a fingerprint of it, so it cannot show it again.
        </Notice>
      )}
      {tokens && (tokens.length ? (
        <ul className="settings-rows" aria-label="API tokens">
          {tokens.map((token) => (
            <li key={token.id} className="settings-row">
              <div className="settings-row__main">
                <strong className="settings-row__title">{token.name}</strong>
                <Facts as="span">made <RelativeTime at={token.createdAt} now={Date.now()} fallback="some time ago" /> · {token.lastUsedAt ? <>last read <RelativeTime at={token.lastUsedAt} now={Date.now()} fallback="some time ago" /></> : "not used yet"}{token.works === false && <> · stopped working: the account that made it is no longer an owner</>}</Facts>
              </div>
              <div className="settings-row__actions">
                <Button variant="ghost" disabled={busy} onClick={() => void revoke(token)} aria-label={`Revoke ${token.name}`}>Revoke</Button>
              </div>
            </li>
          ))}
        </ul>
      ) : <p className="settings-quiet">No tokens yet.</p>)}
      <form className="settings-form" onSubmit={(event) => { event.preventDefault(); if (ready) void make(); }}>
        <Field label="Token name" hint="What will use it, so you know which to revoke later. Up to 40 characters.">
          <TextInput value={name} maxLength={40} onValueChange={setName} />
        </Field>
        {!owner.free && (
          <Field label="Owner password" hint={owner.asked ? passwordAskedWords : "Making a token asks for it: the token reads with no sign-in."}>
            <SecretInput autoComplete="current-password" value={password} onValueChange={setPassword} />
          </Field>
        )}
        <div className="settings-actions"><Button variant="primary" type="submit" disabled={busy || !ready}>Make a token</Button></div>
        {owner.free && <p className="settings-quiet">{owner.note}</p>}
      </form>
    </Panel>
  );
}
