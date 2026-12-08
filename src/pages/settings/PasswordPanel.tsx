import { useEffect, useState } from "react";
import { fetchPasskeyStatus, recoverPassword } from "../../passkey";
import { Button, Field, Notice, Panel, SecretInput, TextInput } from "../../ui";
import { passwordRule } from "../../passwordRule";

/**
 * Self-service password change for the signed-in account (any role). Other sessions are signed out.
 * A session that began with a recovery code sets one without the old password, with a second,
 * different recovery code as the proof (M61).
 */
export default function PasswordPanel({ csrfToken }: { csrfToken: string }) {
  const [recovering, setRecovering] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  useEffect(() => {
    let live = true;
    fetchPasskeyStatus().then((status) => { if (live) setRecovering(status.signedInWith === "recovery-code"); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  // Typed twice (M50): a typo signed every other device out and left this one with a password nobody knew.
  const [again, setAgain] = useState("");
  const [message, setMessage] = useState<{ tone: "good" | "bad"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true); setMessage(null);
    try {
      if (newPassword !== again) throw new Error("The new password was not typed the same twice.");
      if (recovering) {
        const { recoveryCodesRemaining } = await recoverPassword(csrfToken, recoveryCode.trim(), newPassword);
        setMessage({ tone: "good", text: `Password set. Other devices signed in as you were signed out. ${recoveryCodesRemaining} recovery code${recoveryCodesRemaining === 1 ? "" : "s"} left${recoveryCodesRemaining < 3 ? "; make new ones under Passkeys" : ""}.` });
        setRecovering(false); setRecoveryCode(""); setNewPassword(""); setAgain("");
        return;
      }
      const response = await fetch("/api/v1/auth/password", { method: "POST", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ currentPassword, newPassword }) });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error ?? "Could not change the password");
      setMessage({ tone: "good", text: "Password changed. Other devices signed in as you were signed out." });
      setCurrentPassword(""); setNewPassword(""); setAgain("");
    } catch (requestError) {
      setMessage({ tone: "bad", text: requestError instanceof Error ? requestError.message : "Could not change the password" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel title="Your password" meta={`${passwordRule.min} characters or more`} padded className="settings-panel">
      <form className="settings-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        {recovering ? (
          <Field label="Another recovery code" hint="You signed in with a recovery code. A second, different one sets a new password without the old one.">
            <TextInput mono autoComplete="one-time-code" spellCheck={false} autoCapitalize="characters" placeholder="XXXXX-XXXXX-XXXXX-XXXXX" value={recoveryCode} onValueChange={setRecoveryCode} required />
          </Field>
        ) : (
          <Field label="Current password">
            <SecretInput autoComplete="current-password" value={currentPassword} onValueChange={setCurrentPassword} required />
          </Field>
        )}
        <Field label="New password" hint="Changing it signs out your other devices; this one stays signed in.">
          <SecretInput autoComplete="new-password" minLength={passwordRule.min} maxLength={passwordRule.max} value={newPassword} onValueChange={setNewPassword} required />
        </Field>
        <Field label="New password again" hint={again && again !== newPassword ? "Not the same yet" : undefined}>
          <SecretInput autoComplete="new-password" minLength={passwordRule.min} maxLength={passwordRule.max} value={again} onValueChange={setAgain} required />
        </Field>
        <div className="settings-actions"><Button type="submit" busy={busy}>{recovering ? "Set the new password" : "Change password"}</Button></div>
      </form>
      {message && <Notice tone={message.tone === "good" ? "success" : "danger"} live>{message.text}</Notice>}
    </Panel>
  );
}
