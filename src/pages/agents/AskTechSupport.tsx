import { useEffect, useState } from "react";
import { openView } from "../../activityEvents";
import { ApiError } from "../../http";
import { Button, Field, Notice, Sheet, Textarea } from "../../ui";
import { agentsApi, type AboutTarget, type AgentSummary } from "./api";
import { errorText, sendKeyHint } from "./format";

/*
 * "Ask Tech Support about this" (M107, features A2.1): on a failed job and on an app that is not
 * healthy, when a Tech Support agent takes this person's questions. The question is started here and
 * its answer opens on the Agents page as it is written.
 */

// One read of the agents for every button on a page: Repair lists a button for each failed job.
let techSupport: { at: number; agent: Promise<AgentSummary | null> } | null = null;
const readTechSupport = () => {
  if (!techSupport || Date.now() - techSupport.at > 60_000) {
    techSupport = {
      at: Date.now(),
      agent: agentsApi.overview().then(
        (overview) => (overview.module.enabled ? overview.agents.find((agent) => agent.template === "it-support" && agent.canAsk && !agent.paused) ?? null : null),
        () => null,
      ),
    };
  }
  return techSupport.agent;
};

export function AskTechSupport({ csrfToken, question, about = null, label = "Ask Tech Support" }: { csrfToken: string; question: string; about?: AboutTarget | null; label?: string }) {
  const [agent, setAgent] = useState<AgentSummary | null>(null);
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState(question);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void readTechSupport().then((found) => { if (live) setAgent(found); });
    return () => { live = false; };
  }, []);
  if (!agent || !csrfToken) return null;
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    try {
      // A job pruned since the page read it is not one BoxPilot can carry: the question names it, so it goes without it.
      const started = await agentsApi.ask(csrfToken, agent.id, text.trim(), about).catch((failure: unknown) => {
        if (about && failure instanceof ApiError && failure.code === "job_not_found") return agentsApi.ask(csrfToken, agent.id, text.trim());
        throw failure;
      });
      setAsking(false);
      openView("agents", { tab: "test", agent: agent.id, run: started.id });
    } catch (requestError) {
      setError(errorText(requestError, "The question could not be sent"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant="ghost" aria-haspopup="dialog" onClick={() => { setText(question); setError(null); setAsking(true); }}>{label}</Button>
      {asking && (
        <Sheet side="center" size="sm" kicker="Ask" title={agent.name} onClose={() => setAsking(false)} onSubmit={() => void send()}
          footer={<Button type="submit" variant="primary" disabled={!text.trim() || busy}>{busy ? "Sending…" : "Ask"}</Button>}>
          {error && <Notice tone="danger" live>{error}</Notice>}
          <Field label="Question" hint={`${sendKeyHint()}The answer opens on the Agents page as it is written.`}>
            <Textarea rows={4} maxLength={2000} value={text} onValueChange={(next) => { setText(next); setError(null); }}
              onKeyDown={(event) => { if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } }} />
          </Field>
        </Sheet>
      )}
    </>
  );
}
