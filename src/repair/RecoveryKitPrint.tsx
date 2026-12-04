import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { errorWords, readJson } from "../http";
import { Button, Field, Notice, Panel, TextInput, Textarea } from "../ui";
import "./kit-print.css";

/*
 * The recovery kit on paper (M61): the "if I'm not around" sheet first, then the order to rebuild
 * in, opening the cloud copy, and what has to be kept apart from this server. What reaches the
 * paper is the kit as the server built it, which holds no secret (its boundary says so), plus the
 * owner's own words; the cloud copy's passphrase and the provider's keys are named, never printed.
 */

export interface KitForPaper {
  generatedAt: string;
  product: { name: string; version: string };
  summary: { verified: number; actionRequired: number; operatorChecks: number; total: number };
  recoveryOrder?: Array<{ order: number; title: string; instruction: string }>;
  cloudCopy?: { configured: boolean; provider: string | null; config: string[]; notes: string[] };
  externalItems?: string[];
}
export interface AwaySheet { contact: string; notes: string; updatedAt: string | null }
const sheetFrom = (read: Partial<AwaySheet> | null): AwaySheet => ({ contact: typeof read?.contact === "string" ? read.contact : "", notes: typeof read?.notes === "string" ? read.notes : "", updatedAt: typeof read?.updatedAt === "string" ? read.updatedAt : null });

/** Tells the server the kit was saved, for Setup's "Protect this server". A failure here costs nothing the owner can see. */
export function noteKitSaved(csrfToken: string, how: "download" | "print"): void {
  void fetch("/api/v1/settings/recovery-kit", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ how }) }).catch(() => {});
}

/** The pages, drawn only for the printer: on screen the sheet is not there. */
export function RecoveryKitPaper({ kit, away, host }: { kit: KitForPaper; away: AwaySheet | null; host: string }) {
  const made = new Date(kit.generatedAt).toLocaleString();
  return createPortal(
    <div className="kit-print" data-testid="kit-print">
      <section className="kit-print__page">
        <h1>If I'm not around</h1>
        <p className="kit-print__meta">BoxPilot on {host} · recovery kit made {made}</p>
        <h2>Who to call</h2>
        <p className="kit-print__words">{away?.contact || "Nobody is named yet."}</p>
        <h2>What they should know</h2>
        <p className="kit-print__words">{away?.notes || "Nothing written yet."}</p>
        <h2>What to keep apart from this server</h2>
        <ul>{(kit.externalItems ?? []).map((item) => <li key={item}>{item}</li>)}</ul>
      </section>
      <section className="kit-print__page">
        <h1>Rebuilding this server</h1>
        <p className="kit-print__meta">{kit.product.name} {kit.product.version} · {kit.summary.verified} of {kit.summary.total} recovery checks verified{kit.summary.actionRequired ? `, ${kit.summary.actionRequired} to sort out` : ""}</p>
        <ol className="kit-print__order">
          {(kit.recoveryOrder ?? []).map((step) => <li key={step.order}><strong>{step.title}.</strong> {step.instruction}</li>)}
        </ol>
        {kit.cloudCopy?.configured && (
          <>
            <h2>Opening the cloud copy without BoxPilot</h2>
            <p>An rclone configuration that reads it; the parts in angle brackets are kept elsewhere, not on this paper.</p>
            <pre className="kit-print__code">{kit.cloudCopy.config.join("\n")}</pre>
            <ul>{kit.cloudCopy.notes.map((note) => <li key={note}>{note}</li>)}</ul>
          </>
        )}
      </section>
    </div>,
    document.body,
  );
}

/** The owner's words for the first page: who to call and what they should know. */
export function AwaySheetPanel({ csrfToken, onChange }: { csrfToken: string; onChange?: (sheet: AwaySheet) => void }) {
  const [sheet, setSheet] = useState<AwaySheet | null>(null);
  const [contact, setContact] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; words: string } | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/v1/settings/away-sheet").then((response) => readJson<Partial<AwaySheet>>(response)).then((answer) => {
      if (!live) return;
      const read = sheetFrom(answer);
      setSheet(read); setContact(read.contact); setNotes(read.notes); onChange?.(read);
    }).catch((error) => { if (live) setMessage({ tone: "danger", words: errorWords(error, "The sheet could not be read") }); });
    return () => { live = false; };
  }, [onChange]);
  const save = async () => {
    setBusy(true); setMessage(null);
    try {
      const saved = sheetFrom(await readJson<Partial<AwaySheet>>(await fetch("/api/v1/settings/away-sheet", { method: "PUT", headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken }, body: JSON.stringify({ contact, notes }) })));
      setSheet(saved); setContact(saved.contact); setNotes(saved.notes); onChange?.(saved);
      setMessage({ tone: "success", words: "Saved. It is the first page of the printed kit." });
    } catch (error) {
      setMessage({ tone: "danger", words: errorWords(error, "The sheet could not be saved") });
    } finally {
      setBusy(false);
    }
  };
  const changed = sheet !== null && (contact !== sheet.contact || notes !== sheet.notes);
  return (
    <Panel title="If I'm not around" meta={sheet?.updatedAt ? `saved ${new Date(sheet.updatedAt).toLocaleDateString()}` : "printed with the kit"} padded className="rp-away">
      <form className="rp-away__form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <Field label="Who to call" hint="Someone who can look after this server, and how to reach them.">
          <TextInput maxLength={300} value={contact} onValueChange={setContact} />
        </Field>
        <Field label="What they should know" hint="Where the server and the backup drive are, who uses what on it, where the passwords are kept. Not the passwords themselves: this is printed.">
          <Textarea rows={5} maxLength={4000} value={notes} onValueChange={setNotes} />
        </Field>
        <div className="rp-away__actions"><Button type="submit" busy={busy} disabled={!changed}>Save the sheet</Button></div>
      </form>
      {message && <Notice tone={message.tone} live>{message.words}</Notice>}
    </Panel>
  );
}
