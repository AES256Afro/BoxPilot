import { useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "../../http";
import { passwordAskedWords, type OwnerPassword } from "../../ownerPassword";
import { Button, Field, Notice, SecretInput, Sheet } from "../../ui";
import { errorText } from "./format";

/*
 * The owner's password before a change to how agents run (M37): turning them on, the runtime, quiet
 * hours, the knowledge sources, who in Zulip asks as whom. The same rule as the assistant's model
 * address: this decides where the server's facts go. The server checks the password; this only asks
 * for it and says what failed.
 *
 * M111 (audit design 6.1, QoL 6.1): a password typed in the last few minutes on this session stands,
 * as on the Settings page (src/ownerPassword.tsx). Inside that window a plain save goes at once
 * (`sendWithoutPassword`) and a sheet that explains a change shows no field; the field comes back
 * only when the server says the window has ended.
 */

/** The server's 401 for a change sent without a password once the window had ended. */
function passwordWanted(error: unknown): boolean {
  return error instanceof ApiError && error.status === 401 && error.code === "reauthentication_required";
}

/**
 * Sends `change` with no password while the window is open. "ask" when the sheet must ask instead:
 * there is no window, or the server said it had ended. Any other failure is the caller's to say.
 */
export async function sendWithoutPassword(owner: OwnerPassword, change: (password: null) => Promise<void>): Promise<"sent" | "ask"> {
  if (!owner.free) return "ask";
  try {
    await change(null);
    return "sent";
  } catch (error) {
    if (!passwordWanted(error)) throw error;
    owner.refused();
    return "ask";
  }
}

export interface PasswordSheetProps {
  title: string;
  /** What will change, in a sentence or two. */
  children?: ReactNode;
  confirmLabel: string;
  /** The page's own window state, so a refusal the page heard already shows the field here. */
  owner: OwnerPassword;
  /** `password` is null inside the window. */
  onConfirm: (password: string | null) => Promise<void>;
  onClose: () => void;
}

export function PasswordSheet({ title, children, confirmLabel, owner, onConfirm, onClose }: PasswordSheetProps) {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!owner.free && !password) { setError("Type your password"); return; }
    setBusy(true);
    try {
      await onConfirm(owner.free ? null : password);
      onClose();
    } catch (requestError) {
      // Sent inside a window that had just ended: the field shows, to send it again with it.
      if (owner.free && passwordWanted(requestError)) owner.refused();
      else setError(errorText(requestError, "That did not work"));
      setBusy(false);
    }
  };
  return (
    <Sheet side="center" size="sm" kicker="Agents" title={title} onClose={onClose}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" busy={busy} onClick={() => void submit()}>{confirmLabel}</Button></>}>
      <form className="agents-password" onSubmit={(event) => void submit(event)}>
        {children}
        {owner.free
          ? <p className="agents-dim">{owner.note}</p>
          : (
            <Field label="Your password" hint={owner.asked ? passwordAskedWords : undefined} error={error ?? undefined}>
              <SecretInput autoComplete="current-password" value={password} onValueChange={setPassword} />
            </Field>
          )}
        {owner.free && error && <Notice tone="danger" live>{error}</Notice>}
      </form>
    </Sheet>
  );
}
