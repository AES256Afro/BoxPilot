import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AuthError, bootstrapOwner, fetchIdentityOptions, loginOwner, loginWithTailscale, pollGithubSignIn, startGithubSignIn, type AuthStatus, type GithubFlow, type IdentityOptions, type SignedOutReason } from "../../auth";
import { errorWords } from "../../http";
import { connected, useConnection } from "../../pwa/connection";
import { passkeysSupported, signInWithPasskey, signInWithRecoveryCode } from "../../passkey";
import { Button, CodeBlock, CopyButton, Field, Progress, SecretInput, TextInput } from "../../ui";
import { ThemeSwitch } from "../../ui/ThemeSwitch";
import { useSigninStyle } from "./signinStyle";
import "./signin.css";
import { passwordRule, tooShort } from "../../passwordRule";

/*
 * The sign-in page (M33.13): the first thing anyone sees, so it has Home's welcome rather than the
 * console's density - the Launcher's wallpaper and one glass card. The ways in are offered in the
 * order they are worth using: a passkey, then GitHub, then Tailscale, then the password. When a
 * session this browser had has ended (M36) the card says why and which page signing in goes back
 * to; the address keeps that page, so signing in lands on it.
 *
 * Two screens hold the same controls (signinStyle.ts): the terminal, the default, a console window
 * whose ways in are numbered and answer their number key; and the classic glass card.
 */

/** The ways in, as far as an error needs to know which one it belongs to. */
type Way = "passkey" | "github" | "tailscale" | "password" | "recovery";

/** Why a session this browser had is gone, and the page signing in goes back to (M36). */
export interface SignedOutNotice { reason: SignedOutReason; page: string | null }

export function signedOutWords({ reason, page }: SignedOutNotice): string {
  const back = page ? ` Sign in to go back to ${page}.` : " Sign in to carry on.";
  if (reason === "address-changed") return `You were signed out because this sign-in came from a different network address, as it does when a phone or laptop changes networks.${back}`;
  return reason === "expired"
    ? `Your session ended: a sign-in lasts twelve hours after you last used BoxPilot (three days at most), and restarts and updates do not end it.${back}`
    : `You were signed out from somewhere else: a password change, a role change or "sign out everywhere else" ends this browser's session.${back}`;
}

/** The wallpaper, the theme in the corner, and the glass card with the BoxPilot mark; or the terminal window. */
function SignInFrame({ labelledBy, children }: { labelledBy: string; children: ReactNode }) {
  const style = useSigninStyle();
  if (style === "terminal") return (
    <main className="signin-page signin-page--terminal">
      <div className="signin-corner"><ThemeSwitch compact /></div>
      <section className="signin-term" aria-labelledby={labelledBy}>
        <div className="signin-term__bar">
          <span className="signin-term__dots" aria-hidden="true"><i></i><i></i><i></i></span>
          <span>boxpilot: sign in</span>
          <span className="signin-term__version">v{__BOXPILOT_VERSION__}</span>
        </div>
        <div className="signin-term__body">{children}</div>
      </section>
    </main>
  );
  return (
    <main className="signin-page">
      <div className="signin-corner"><ThemeSwitch compact /></div>
      <section className="signin-card" aria-labelledby={labelledBy}>
        <div className="signin-brand">
          <span className="signin-brand__mark" aria-hidden="true">B</span>
          <span className="signin-brand__words"><strong>BoxPilot</strong><small>Ubuntu server setup and management</small></span>
        </div>
        {children}
      </section>
      <p className="signin-version">BoxPilot {__BOXPILOT_VERSION__}</p>
    </main>
  );
}

/** While the first answer about the session is on its way. */
export function SignInLoading() {
  const titleId = useId();
  return (
    <SignInFrame labelledBy={titleId}>
      <h1 id={titleId} className="signin-title">Loading BoxPilot…</h1>
      <Progress label="Asking BoxPilot whether you are signed in" hideLabel />
    </SignInFrame>
  );
}

/** The waits between asking again by itself: a restart is over in seconds, a longer outage is asked about twice a minute. */
const retryDelaysMs = [2_000, 4_000, 8_000, 15_000, 30_000];

/**
 * BoxPilot did not answer the question whether anyone is signed in. Most often it is restarting (an
 * update), so the screen asks again by itself (M89): on a widening timer, and at once when the
 * connection watcher hears BoxPilot again. The owner can ask now, and is told what else to check.
 */
export function SignInUnavailable({ problem, onRetry }: { problem: string; /** Asks again; the screen goes when it is answered. */ onRetry?: () => Promise<unknown> }) {
  const titleId = useId();
  const connection = useConnection();
  const reachable = connected(connection);
  const [attempt, setAttempt] = useState(0);
  const [asking, setAsking] = useState(false);
  const askingNow = useRef(false);
  const latest = useRef(onRetry);
  useEffect(() => { latest.current = onRetry; }, [onRetry]);
  const ask = useCallback(() => {
    const retry = latest.current;
    if (!retry || askingNow.current) return;
    askingNow.current = true;
    setAsking(true);
    void retry().finally(() => { askingNow.current = false; setAsking(false); setAttempt((count) => count + 1); });
  }, []);
  // The next try, a little later each time; an answer unmounts this screen and its timer with it.
  useEffect(() => {
    if (!onRetry) return undefined;
    const timer = window.setTimeout(ask, retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)]);
    return () => window.clearTimeout(timer);
  }, [attempt, ask, onRetry]);
  // BoxPilot answered the connection watcher's health check: ask now rather than wait out the timer.
  const wasReachable = useRef(reachable);
  useEffect(() => {
    if (reachable && !wasReachable.current) ask();
    wasReachable.current = reachable;
  }, [reachable, ask]);
  return (
    <SignInFrame labelledBy={titleId}>
      <span className="signin-kicker">Connection failed</span>
      <h1 id={titleId} className="signin-title">BoxPilot is unavailable</h1>
      <p className="signin-error" role="alert">{problem}</p>
      <p className="signin-hint">
        {connection.online
          ? "The server may be restarting; an update takes a minute or two. Away from home? Check that Tailscale is connected on this device."
          : "This device is offline. Connect it to a network, and to Tailscale when away from home."}
        {onRetry && " This page asks again by itself and opens when BoxPilot answers."}
      </p>
      <Button variant="primary" busy={asking} onClick={onRetry ? ask : () => window.location.reload()}>Try again</Button>
    </SignInFrame>
  );
}

/** Resets an account's password from the server itself (scripts/boxpilot-owner.mjs), when nothing else is left. */
const resetCommand = "sudo /usr/local/bin/node /opt/boxpilot/scripts/boxpilot-owner.mjs reset-password <user name>";

export default function SignInPage({ bootstrapRequired, onAuthenticated, notice = null }: { bootstrapRequired: boolean; onAuthenticated: (status: AuthStatus) => void; notice?: SignedOutNotice | null }) {
  const titleId = useId();
  // Empty, not "operator" (M50): that is a role's name, and nobody's username by default.
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [bootstrapToken, setBootstrapToken] = useState("");
  const [submitting, setSubmitting] = useState(false);
  // What failed, and which way in it belongs to: said under the control that was pressed, not in
  // the password form whatever it was (a refused passkey read as a wrong password).
  const [failure, setFailure] = useState<{ way: Way; words: string } | null>(null);
  const setError = (words: string | null, way: Way = "password") => setFailure(words ? { way, words } : null);
  const errorFor = (way: Way) => (failure?.way === way ? <p className="signin-error" role="alert">{failure.words}</p> : null);
  const [identity, setIdentity] = useState<IdentityOptions | null>(null);
  const [github, setGithub] = useState<GithubFlow | null>(null);
  const [githubStatus, setGithubStatus] = useState<string | null>(null);
  const pollTimer = useRef<number | null>(null);
  const style = useSigninStyle();
  const ways = useRef<HTMLDivElement | null>(null);
  // Bumped by Cancel and on unmount so a poll already in flight does not schedule another.
  const flowGeneration = useRef(0);

  useEffect(() => {
    if (bootstrapRequired) return;
    fetchIdentityOptions().then(setIdentity).catch(() => setIdentity(null));
  }, [bootstrapRequired]);
  useEffect(() => () => { flowGeneration.current += 1; if (pollTimer.current) window.clearTimeout(pollTimer.current); }, []);
  // The terminal numbers the ways in; pressing a number presses that way, unless you are typing.
  useEffect(() => {
    if (style !== "terminal") return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || !/^[1-9]$/.test(event.key)) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      const button = ways.current?.querySelectorAll<HTMLButtonElement>(":scope > .ui-button")[Number(event.key) - 1];
      if (!button || button.disabled) return;
      event.preventDefault();
      button.click();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [style]);

  // First Tailscale sign-in from a browser confirms the password once; the server then remembers the browser.
  const [devicePrompt, setDevicePrompt] = useState<{ username: string } | null>(null);
  const [devicePassword, setDevicePassword] = useState("");
  const tailscaleSignIn = async (password?: string) => {
    setSubmitting(true); setError(null);
    try {
      onAuthenticated(await loginWithTailscale(password));
      setDevicePrompt(null); setDevicePassword("");
    } catch (requestError) {
      if (requestError instanceof AuthError && requestError.code === "device_password_required") { setDevicePrompt({ username: requestError.username ?? "" }); if (password) setError("That password was not accepted", "tailscale"); }
      else setError(errorWords(requestError, "Tailscale sign-in failed"), "tailscale");
    } finally { setSubmitting(false); }
  };

  const canPasskey = passkeysSupported();
  const passkeySignIn = async () => {
    setSubmitting(true); setError(null);
    try { onAuthenticated(await signInWithPasskey()); }
    catch (requestError) { setError(errorWords(requestError, "Passkey sign-in failed"), "passkey"); }
    finally { setSubmitting(false); }
  };

  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  const recoverySignIn = async () => {
    setSubmitting(true); setError(null);
    try { onAuthenticated(await signInWithRecoveryCode(recoveryCode)); }
    catch (requestError) { setError(errorWords(requestError, "That recovery code was not accepted"), "recovery"); }
    finally { setSubmitting(false); }
  };

  const githubSignIn = async () => {
    const generation = ++flowGeneration.current;
    const current = () => generation === flowGeneration.current;
    setError(null); setGithubStatus("Starting…");
    try {
      const flow = await startGithubSignIn();
      if (!current()) return;
      setGithub(flow); setGithubStatus("Waiting for you to authorize on GitHub…");
      const poll = async () => {
        try {
          const result = await pollGithubSignIn(flow.flowId);
          if (!current()) return;
          if (result.status === "complete" && result.session) { onAuthenticated(result.session); return; }
          if (result.status === "pending") { pollTimer.current = window.setTimeout(() => void poll(), flow.intervalSeconds * 1000); return; }
          setGithub(null); setGithubStatus(null); setError(result.error ?? (result.status === "expired" ? "The GitHub code expired; try again." : result.status === "denied" ? "GitHub authorization was denied." : "GitHub sign-in failed."), "github");
        } catch (pollError) {
          if (!current()) return;
          setGithub(null); setGithubStatus(null); setError(errorWords(pollError, "GitHub sign-in failed"), "github");
        }
      };
      pollTimer.current = window.setTimeout(() => void poll(), flow.intervalSeconds * 1000);
    } catch (requestError) {
      if (!current()) return;
      setGithubStatus(null); setError(errorWords(requestError, "GitHub sign-in failed"), "github");
    }
  };

  const cancelGithub = () => {
    flowGeneration.current += 1;
    if (pollTimer.current) window.clearTimeout(pollTimer.current);
    pollTimer.current = null;
    setGithub(null); setGithubStatus(null);
  };

  // The second step of a password sign-in for an account with an authenticator app (M61): the
  // password stays in the form, and the code goes with it.
  const [codeAsked, setCodeAsked] = useState(false);
  const [authenticatorCode, setAuthenticatorCode] = useState("");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const result = bootstrapRequired
        ? await bootstrapOwner(username, password, bootstrapToken)
        : await loginOwner(username, password, codeAsked ? authenticatorCode.replace(/\s/g, "") : undefined);
      onAuthenticated(result);
    } catch (requestError) {
      if (requestError instanceof AuthError && requestError.code === "authenticator_required") { setCodeAsked(true); setAuthenticatorCode(""); }
      else {
        if (requestError instanceof AuthError && requestError.code === "authenticator_rejected") setAuthenticatorCode("");
        if (requestError instanceof AuthError && requestError.code === "invalid_credentials") setCodeAsked(false);
        setError(errorWords(requestError, "Authentication failed"));
      }
    } finally {
      setSubmitting(false);
    }
  };

  // The ways in, best first. The first one offered is the card's main button.
  const passkey = !bootstrapRequired && Boolean(identity?.passkey?.registered && canPasskey);
  const githubReady = !bootstrapRequired && Boolean(identity?.github.configured);
  const tailscale = !bootstrapRequired && Boolean(identity?.tailscale.linked);
  const lead = passkey ? "passkey" : githubReady ? "github" : tailscale ? "tailscale" : "password";
  const variantFor = (way: typeof lead) => (lead === way ? "primary" : "secondary");
  const heading = bootstrapRequired ? "Claim this BoxPilot server" : notice?.reason === "expired" ? "Your session ended" : "Sign in to BoxPilot";

  return (
    <SignInFrame labelledBy={titleId}>
      <span className="signin-kicker">{bootstrapRequired ? "Server-local owner setup" : "Private administration"}</span>
      <h1 id={titleId} className="signin-title">{heading}</h1>
      {notice && <p className="signin-notice" role="status">{signedOutWords(notice)}</p>}
      <p className="signin-lead">{bootstrapRequired
        ? "Make a one-time setup code from an SSH session on the server, then create the first owner here."
        : "Sign in with this server's own BoxPilot account."}</p>

      {bootstrapRequired && (
        <div className="signin-bootstrap">
          <CodeBlock label="Run on the server">sudo -u boxpilot env BOXPILOT_STATE_DIRECTORY=/var/lib/boxpilot /usr/local/bin/node /opt/boxpilot/scripts/boxpilot-owner.mjs create-bootstrap-token</CodeBlock>
          <p className="signin-hint">The setup code expires in 15 minutes. Keep it out of chat and logs.</p>
        </div>
      )}

      {(passkey || githubReady || tailscale) && (
        <div className="signin-ways" role="group" aria-label="Ways to sign in" ref={ways}>
          {passkey && <Button variant={variantFor("passkey")} disabled={submitting} onClick={() => void passkeySignIn()}>Sign in with a passkey</Button>}
          {errorFor("passkey")}
          {githubReady && !github && <Button variant={variantFor("github")} disabled={submitting || Boolean(githubStatus)} onClick={() => void githubSignIn()}>Sign in with GitHub</Button>}
          {github && (
            <div className="signin-device" aria-live="polite">
              <span>Open <a href={github.verificationUri} target="_blank" rel="noreferrer">{github.verificationUri}</a> and enter</span>
              <span className="signin-device__copy"><code className="signin-device__code">{github.userCode}</code><CopyButton value={github.userCode} label="Copy code" /></span>
              <span className="signin-hint">{githubStatus}</span>
              <Button variant="ghost" onClick={cancelGithub}>Cancel</Button>
            </div>
          )}
          {errorFor("github")}
          {tailscale && identity && <Button variant={variantFor("tailscale")} disabled={submitting} onClick={() => void tailscaleSignIn()}>Continue as {identity.tailscale.displayName ?? identity.tailscale.login} (Tailscale)</Button>}
          {devicePrompt && (
            <form className="signin-form" onSubmit={(event) => { event.preventDefault(); void tailscaleSignIn(devicePassword); }}>
              <p className="signin-hint">First time in this browser: confirm the password for <strong>{devicePrompt.username}</strong>. Next time, Tailscale alone signs you in here.</p>
              <Field label={`Password for ${devicePrompt.username || "this account"}`}>
                <SecretInput autoComplete="current-password" value={devicePassword} onValueChange={setDevicePassword} />
              </Field>
              {errorFor("tailscale")}
              <Button variant="primary" type="submit" disabled={submitting || tooShort(devicePassword)}>Confirm and sign in</Button>
            </form>
          )}
          {!devicePrompt && errorFor("tailscale")}
          <p className="signin-divider"><span>or use your password</span></p>
        </div>
      )}

      <form className="signin-form" onSubmit={(event) => void submit(event)}>
        <Field label="Username">
          <TextInput required autoComplete="username" autoCapitalize="off" spellCheck={false} value={username} onValueChange={setUsername} pattern="[A-Za-z0-9][A-Za-z0-9_.-]{1,31}" />
        </Field>
        <Field label="Password">
          <SecretInput required autoComplete={bootstrapRequired ? "new-password" : "current-password"} minLength={passwordRule.min} maxLength={passwordRule.max} value={password} onValueChange={setPassword} />
        </Field>
        {bootstrapRequired && (
          <Field label="Setup code">
            <SecretInput required autoComplete="off" value={bootstrapToken} onValueChange={setBootstrapToken} />
          </Field>
        )}
        {codeAsked && !bootstrapRequired && (
          <Field label="Code from your authenticator app" hint="Six digits; a new one shows every 30 seconds. Lost the phone? Use a recovery code below.">
            <TextInput required autoFocus mono inputMode="numeric" autoComplete="one-time-code" pattern="[0-9 ]{6,7}" maxLength={7} value={authenticatorCode} onValueChange={setAuthenticatorCode} />
          </Field>
        )}
        {errorFor("password")}
        <Button variant={bootstrapRequired || lead === "password" ? "primary" : "secondary"} type="submit" busy={submitting}>{submitting ? "Verifying…" : bootstrapRequired ? "Create owner" : codeAsked ? "Confirm code" : "Sign in"}</Button>
      </form>

      {/* The way back in when the password is gone: said here, where it is needed, not only in the docs. */}
      {!bootstrapRequired && (
        <details className="signin-forgot">
          <summary>Forgot your password?</summary>
          <p className="signin-hint">Use a recovery code or a passkey if you saved one. Otherwise, from an SSH session on the server, run:</p>
          <span className="signin-device__copy"><code className="signin-forgot__command">{resetCommand}</code><CopyButton value={resetCommand} label="Copy" name="the command" /></span>
          <p className="signin-hint">It asks for a new password twice.</p>
        </details>
      )}

      {!bootstrapRequired && (
        recoveryOpen ? (
          <form className="signin-form signin-recovery" onSubmit={(event) => { event.preventDefault(); void recoverySignIn(); }}>
            <p className="signin-hint">Lost every passkey and your password? Enter one of the recovery codes you saved.</p>
            <Field label="Recovery code">
              <TextInput mono autoComplete="one-time-code" spellCheck={false} autoCapitalize="characters" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" value={recoveryCode} onValueChange={setRecoveryCode} />
            </Field>
            {errorFor("recovery")}
            <div className="signin-row">
              <Button variant="primary" type="submit" disabled={submitting || recoveryCode.trim().length < 16}>Use recovery code</Button>
              <Button variant="ghost" onClick={() => { setRecoveryOpen(false); setError(null); }}>Back</Button>
            </div>
          </form>
        ) : (
          <Button variant="ghost" className="signin-recovery-link" onClick={() => { setRecoveryOpen(true); setError(null); }}>Use a recovery code instead</Button>
        )
      )}

      {!bootstrapRequired && identity && identity.tailscale.available && !identity.tailscale.linked && (
        <div className="signin-notes">
          {identity.tailscale.available && !identity.tailscale.linked && <p className="signin-hint">Connected over Tailscale as {identity.tailscale.login}. Sign in with your password, then link it in <strong>Settings → Account &amp; sign-in</strong> to skip the password next time.</p>}
          {/* The GitHub hint is in Settings, where the owner sets it up (M50): on the sign-in page it sent viewers to a panel they cannot see. */}
        </div>
      )}
    </SignInFrame>
  );
}
