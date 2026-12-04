import { useCallback, useEffect, useState } from "react";
import { confirmAuthenticator, fetchPasskeyStatus, removeAuthenticator, startAuthenticator, type AuthenticatorState } from "../../passkey";
import { Button, CodeBlock, Field, Notice, Panel, SecretInput, TextInput } from "../../ui";

/** The key as a person types it: groups of four. */
const groupedKey = (secret: string) => secret.match(/.{1,4}/g)?.join(" ") ?? secret;

/**
 * Settings → Account & sign-in: an authenticator app as the second step of password sign-in (M61).
 * Adding one asks for the password, shows the key once, and is on only after the app's first code
 * is right, so a key mistyped into the app never locks anyone out. Passkeys, Tailscale and GitHub
 * sign-in are not asked for a code; a recovery code still signs in without one.
 */
export default function AuthenticatorPanel({ csrfToken }: { csrfToken: string }) {
  const [state, setState] = useState<AuthenticatorState | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [step, setStep] = useState<"idle" | "password" | "key" | "remove">("idle");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState<{ secret: string; uri: string; waitMinutes: number } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const status = await fetchPasskeyStatus();
      setState(status.authenticator ?? { enabled: false, addedAt: null });
      setReadError(null);
    } catch (requestError) {
      setReadError(requestError instanceof Error ? requestError.message : "Could not read the authenticator app's state");
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const reset = () => { setStep("idle"); setPassword(""); setPending(null); setCode(""); setError(null); };
  const act = async (work: () => Promise<void>) => {
    setBusy(true); setError(null); setMessage(null);
    try { await work(); } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Request failed"); } finally { setBusy(false); }
  };
  const begin = () => act(async () => {
    setPending(await startAuthenticator(csrfToken, password));
    setPassword(""); setStep("key");
  });
  const confirm = () => act(async () => {
    setState(await confirmAuthenticator(csrfToken, code.replace(/\s/g, "")));
    reset();
    setMessage("The authenticator app is on. Signing in with your password now asks for its code too.");
  });
  const remove = () => act(async () => {
    setState(await removeAuthenticator(csrfToken, password));
    reset();
    setMessage("The authenticator app was removed. Your password alone signs you in again.");
  });

  const meta = state?.enabled ? "on" : state ? "off" : undefined;
  return (
    <Panel title="Authenticator app" meta={meta} padded className="settings-panel">
      {readError && <Notice tone="danger" live title="Could not read the authenticator app's state" action={<Button onClick={() => void refresh()}>Try again</Button>}>{readError}</Notice>}
      {!state && !readError && <p className="settings-quiet">Reading…</p>}
      {state?.enabled && step !== "remove" && (
        <>
          <p className="settings-quiet">On since {state.addedAt ? new Date(state.addedAt).toLocaleDateString() : "it was added"}. Signing in with your password asks for the app's six-digit code. Passkeys and recovery codes sign in without one.</p>
          <div className="settings-actions"><Button variant="ghost" onClick={() => { reset(); setStep("remove"); }}>Remove the authenticator app</Button></div>
        </>
      )}
      {state?.enabled && step === "remove" && (
        <form className="settings-form" aria-label="Remove the authenticator app" onSubmit={(event) => { event.preventDefault(); void remove(); }}>
          <Field label="Your password, to remove the authenticator app" hint="Your password alone signs you in afterwards.">
            <SecretInput autoComplete="current-password" autoFocus value={password} onValueChange={setPassword} required />
          </Field>
          <div className="settings-actions">
            <Button variant="ghost" type="button" disabled={busy} onClick={reset}>Keep it</Button>
            <Button variant="primary" type="submit" busy={busy} disabled={!password}>Remove</Button>
          </div>
        </form>
      )}
      {state && !state.enabled && step === "idle" && (
        <>
          <p className="settings-quiet">Ask for a six-digit code from an app on your phone as well as your password, so a password that leaks is not enough to sign in.</p>
          <div className="settings-actions"><Button onClick={() => { reset(); setStep("password"); }}>Add an authenticator app</Button></div>
        </>
      )}
      {state && !state.enabled && step === "password" && (
        <form className="settings-form" aria-label="Add an authenticator app" onSubmit={(event) => { event.preventDefault(); void begin(); }}>
          <Field label="Your password, to add an authenticator app">
            <SecretInput autoComplete="current-password" autoFocus value={password} onValueChange={setPassword} required />
          </Field>
          <div className="settings-actions">
            <Button variant="ghost" type="button" disabled={busy} onClick={reset}>Cancel</Button>
            <Button variant="primary" type="submit" busy={busy} disabled={!password}>Show the key</Button>
          </div>
        </form>
      )}
      {state && !state.enabled && step === "key" && pending && (
        <form className="settings-form" aria-label="Confirm the authenticator app" onSubmit={(event) => { event.preventDefault(); void confirm(); }}>
          <p className="settings-quiet">In the app, add an account and type this key (it is time-based), or open the link on the phone that has the app. The key is shown once and works for {pending.waitMinutes} minutes until a code confirms it.</p>
          <CodeBlock label="Key">{groupedKey(pending.secret)}</CodeBlock>
          <p className="settings-quiet"><a href={pending.uri}>Open in an authenticator app</a></p>
          <Field label="The code the app shows now">
            <TextInput mono inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} value={code} onValueChange={setCode} required />
          </Field>
          <div className="settings-actions">
            <Button variant="ghost" type="button" disabled={busy} onClick={reset}>Cancel</Button>
            <Button variant="primary" type="submit" busy={busy} disabled={code.replace(/\s/g, "").length !== 6}>Turn it on</Button>
          </div>
        </form>
      )}
      {message && <Notice tone="success" live>{message}</Notice>}
      {error && <Notice tone="danger" live>{error}</Notice>}
    </Panel>
  );
}
