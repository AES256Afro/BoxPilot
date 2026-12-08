import { Fragment, useEffect, useState } from "react";
import { errorWords, readJson } from "../http";
import { inspectOperation } from "../operations";
import { tooShort } from "../passwordRule";
import { Button, Field, Panel, RiskTag, SecretInput, TextInput, type RiskTier } from "../ui";
import type { Job } from "./collectors";

interface ApprovalPolicy {
  confirmText?: string | null;
  tier: "low" | "medium" | "high";
  passwordRequired: boolean;
  elevated: boolean;
  mode: "tiered" | "always-password";
  reason: string;
}

const tierCopy: Record<ApprovalPolicy["tier"], { label: string; description: string }> = {
  low: { label: "Low risk", description: "One click." },
  medium: { label: "Medium risk", description: "Confirm to run. Read what it will do first." },
  high: { label: "High risk", description: "Enter your owner password to run this." },
};
const tierWord = (risk: string): RiskTier => (risk === "low" || risk === "medium" || risk === "high" ? risk : "high");

/**
 * The approval desk: whatever job is waiting, which may have been staged on another page or in
 * another tab, with approving and withdrawing it side by side. With nothing waiting, the panel asks
 * the admin service to answer instead. Its errors are said here, beside the button that failed.
 */
export function ApprovalDesk({ csrfToken, job, onChanged }: { csrfToken: string; job: Job | undefined; onChanged: () => Promise<void> }) {
  const [policy, setPolicy] = useState<ApprovalPolicy | null>(null);
  const [password, setPassword] = useState("");
  const [confirmTyped, setConfirmTyped] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canaryResult, setCanaryResult] = useState<string | null>(null);

  // Read once per job waiting, not on every ten-second poll (each brings a new object for the same
  // job): a poll whose read failed swapped the typed confirmation for a password field mid-entry.
  const waitingId = job?.id ?? null;
  useEffect(() => {
    if (!waitingId) { setPolicy(null); return; }
    let cancelled = false;
    fetch(`/api/v1/jobs/${waitingId}/approval`)
      .then((response) => (response.ok ? response.json() : null))
      .then((read: ApprovalPolicy | null) => { if (!cancelled) setPolicy(read); })
      .catch(() => { if (!cancelled) setPolicy(null); });
    return () => { cancelled = true; };
  }, [waitingId]);

  const act = async (request: () => Promise<unknown>, failure: string, after?: () => void) => {
    setPending(true);
    setError(null);
    try {
      await request();
      after?.();
      setPassword("");
      setConfirmTyped("");
      await onChanged();
    } catch (requestError) {
      setError(errorWords(requestError, failure));
    } finally {
      setPending(false);
    }
  };
  const approve = () => {
    if (!job) return;
    const typedPassword = password;
    void act(async () => readJson(await fetch(`/api/v1/jobs/${job.id}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-BoxPilot-CSRF": csrfToken },
      body: JSON.stringify({ ...(password ? { password } : {}), ...(confirmTyped ? { confirmText: confirmTyped } : {}) }),
    })), "Job approval failed.", () => { if (typedPassword) window.dispatchEvent(new Event("boxpilot:auth-changed")); });
  };
  const withdraw = () => {
    if (!job) return;
    void act(async () => readJson(await fetch(`/api/v1/jobs/${encodeURIComponent(job.id)}`, { method: "DELETE", headers: { "X-BoxPilot-CSRF": csrfToken } })), "Could not withdraw the job.");
  };

  const runCanary = async () => {
    setPending(true);
    setError(null);
    setCanaryResult(null);
    try {
      const { result } = await inspectOperation<{ helperVersion: string }>("canary.verify");
      setCanaryResult(`Answered: the admin service is running, version ${result.helperVersion}. Nothing on the server was changed.`);
    } catch (requestError) {
      setError(errorWords(requestError, "The admin service did not answer."));
    } finally {
      setPending(false);
    }
  };

  const tier = policy?.tier ?? "high";
  const passwordRequired = policy ? policy.passwordRequired : true;
  const copy = tierCopy[tier];
  const parameters = Object.entries(job?.parameters ?? {});

  return (
    <Panel title={job ? "Approval desk" : "Admin service"} label={job ? "Approval desk" : "Check the admin service"} className={job ? "rp-desk" : undefined}
      count={job ? { status: "warning", label: "1 waiting" } : undefined}
      meta={job ? undefined : "connection and logging"}>
      <div className="rp-body">
        {error && <p className="rp-note" data-tone="danger" role="alert">{error}</p>}
        {job ? (
          <>
            <p className="rp-row__title">{job.title}</p>
            <p className="rp-row__text"><RiskTag risk={tierWord(job.risk)} /> {job.recovery?.reason ?? "Follow the recorded recovery instructions if verification fails."}</p>
            <dl className="rp-kv" aria-label="What this job will run">
              <dt>operation</dt><dd>{job.type.replace(/^op:/, "")}</dd>
              {parameters.length > 0
                ? parameters.map(([name, value]) => <Fragment key={name}><dt>{name}</dt><dd>{typeof value === "string" ? value : JSON.stringify(value)}</dd></Fragment>)
                : <><dt>parameters</dt><dd>none</dd></>}
            </dl>
            <p className="rp-row__text"><strong>{passwordRequired ? `${copy.label} · password required` : `${copy.label} · ${tier === "low" ? "one click" : "confirm to run"}`}</strong> {passwordRequired ? tierCopy.high.description : copy.description}{policy?.elevated && tier === "high" ? " Your session is elevated, so no password is needed right now." : ""}</p>
            {policy?.confirmText && (
              <Field label="Typed confirmation" hint={<>Type <code>{policy.confirmText}</code> exactly as shown.</>}>
                <TextInput mono autoComplete="off" spellCheck={false} autoCapitalize="off" value={confirmTyped} onValueChange={setConfirmTyped} />
              </Field>
            )}
            {passwordRequired && (
              <Field label="Approval password">
                <SecretInput autoComplete="current-password" value={password} onValueChange={setPassword} revealLabel="Show" />
              </Field>
            )}
            <div className="rp-finding__actions">
              <Button variant="primary" risk={tier} onClick={approve} disabled={pending || (passwordRequired && tooShort(password)) || Boolean(policy?.confirmText && confirmTyped !== policy.confirmText)}>{pending ? "Working…" : tier === "low" && !passwordRequired ? "Run" : "Approve and run"}</Button>
              <Button variant="ghost" onClick={withdraw} disabled={pending}>Withdraw</Button>
            </div>
          </>
        ) : (
          <>
            <p className="rp-row__text">Run this if jobs fail to start or their output is missing: it asks BoxPilot's admin service to answer and writes a small test log.</p>
            <div className="rp-finding__actions"><Button onClick={() => void runCanary()} busy={pending}>{pending ? "Checking…" : "Check the admin service"}</Button></div>
            {canaryResult && <p className="rp-note" data-tone="good" role="status">{canaryResult}</p>}
          </>
        )}
      </div>
    </Panel>
  );
}
