import { askAssistant, openView } from "./activityEvents";
import type { Job } from "./operations";
import { adviseRetry } from "./retryAdvice";
import { Button } from "./ui/Button";
import { stepWords } from "./jobStepWords";

/*
 * Why a job failed (M60), under its error in the job's log: the step it stopped at, the lines of its
 * output that read like the cause, and what to do next, from the same reading of the error that
 * decides whether Home offers "Try again". The assistant can be asked about it with the job as its
 * context, which hands it the job and the end of its log.
 */

/** Words a failing tool prints. Matched per line, so a long log is read once and kept bounded. */
const causePattern = /\b(?:error|errors|failed|failure|fatal|denied|refused|cannot|can't|couldn't|unable|not found|no such|timed out|panic|exception|traceback|invalid|missing|unreachable|already in use|no space left|killed|exit(?:ed)? (?:with )?(?:code|status) [1-9]\d*)\b|^E: |^\s*!/i;

/** The last lines of the output that read like the cause, newest last, without repeats. */
export function causeLines(output: string, max = 6): string[] {
  const kept: string[] = [];
  const seen = new Set<string>();
  const lines = output.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0 && kept.length < max; index -= 1) {
    const line = lines[index].replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
    if (!line || line.length < 4 || !causePattern.test(line) || seen.has(line)) continue;
    seen.add(line);
    kept.push(line.length > 300 ? `${line.slice(0, 300)}…` : line);
  }
  return kept.reverse();
}

export function JobFailure({ job, output, offerPlace = true }: { job: Job; output: string; offerPlace?: boolean }) {
  const failedStep = job.steps.find((step) => step.state === "failed" && step.name !== "log");
  const lines = causeLines(output);
  const advice = adviseRetry(job.error);
  const question = `Why did "${job.title}" fail, and what should I do?`;
  return (
    <section className="jobs-why" aria-label={`Why ${job.title} failed`}>
      <h4 className="jobs-why__title">Why it failed</h4>
      <p className="jobs-why__line">
        {failedStep
          ? <>It stopped at <b>{stepWords(failedStep.name).toLowerCase()}</b>{failedStep.detail ? <>: {failedStep.detail}</> : "."}</>
          : job.error ? "It stopped with the error above." : "It stopped without saying why; the output below is all there is."}
      </p>
      {lines.length > 0 && (
        <>
          <p className="jobs-why__line">The output's last {lines.length === 1 ? "line that reads" : `${lines.length} lines that read`} like the cause:</p>
          <pre className="jobs-why__lines" tabIndex={0} aria-label="Lines that read like the cause">{lines.join("\n")}</pre>
        </>
      )}
      <p className="jobs-why__line">
        {advice.instruction ? <>First: {advice.instruction} </> : null}
        {advice.next ? "The fix is somewhere else in BoxPilot; running it again as it is fails the same way."
          : !advice.retry ? "Running it again as it is fails the same way."
            : advice.instruction ? "Then run it again." : "Nothing in the error rules out a passing problem (the network, a busy disk): running it again may work."}
      </p>
      <div className="jobs-why__actions">
        {advice.next && offerPlace && <Button onClick={() => openView(advice.next!.view, advice.next!.tab ? { tab: advice.next!.tab } : {})}>{advice.next.label}</Button>}
        <Button variant="ghost" onClick={() => askAssistant(question, { jobId: job.id })}>Ask the assistant</Button>
      </div>
    </section>
  );
}
