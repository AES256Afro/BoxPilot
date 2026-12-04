import { openActivity } from "../activityEvents";
import { countOf } from "../data";
import { JobActions } from "../JobActions";
import { jobStatus } from "../jobStatus";
import { stateWords, stepWords } from "../jobStepWords";
import type { Job as ActivityJob } from "../operations";
import { AskTechSupport } from "../pages/agents/AskTechSupport";
import { Button, Panel, StatusChip } from "../ui";
import type { Job } from "./collectors";

/**
 * Every recent job with its steps, in the same words as the Activity drawer (M50): "Checked the
 * request · done", "medium risk", "Awaiting approval", where this printed the server's own step
 * names and states. Each offers what Activity offers for it (M89).
 */
export function ActivityPanel({ jobs, unread, role, csrfToken, onReview, onRetry }: {
  jobs: Job[];
  unread: boolean;
  role: string;
  csrfToken: string;
  onReview: (job: ActivityJob) => void;
  onRetry: (job: ActivityJob) => void;
}) {
  return (
    <Panel title="Activity" label="Activity on this server" count={jobs.length ? { status: jobs.some((job) => job.state === "failed") ? "warning" : "neutral", label: String(jobs.length) } : undefined}
      meta={unread ? (jobs.length ? "not read · from the last check" : "not read") : "every job, with its steps"}>
      {jobs.length === 0 ? <p className="rp-quiet">{unread ? "Activity is unavailable." : "Nothing has run yet."} Every change you approve appears here with its steps.</p> : (
        <div className="rp-rows">
          {jobs.map((job) => (
            <details className="rp-job" key={job.id} open={job === jobs[0]} data-status={job.state === "completed" ? "good" : job.state === "failed" ? "danger" : "neutral"}>
              <summary>
                <strong>{job.title}</strong>
                <span className="rp-job__meta">{/^(low|medium|high)$/.test(job.risk) ? `${job.risk} risk · ` : ""}{countOf(job.steps.length, "step")}{job.createdAt ? ` · ${new Date(job.createdAt).toLocaleString()}` : ""}</span>
                <StatusChip status={job.state === "completed" ? "good" : job.state === "failed" ? "danger" : "neutral"}>{jobStatus(job as unknown as ActivityJob).label}</StatusChip>
              </summary>
              {job.steps.length > 0 && <ol className="rp-job__steps">{job.steps.map((step, index) => <li key={`${step.createdAt}-${index}`}><span>{stateWords(step.state)}</span><strong>{stepWords(step.name)}</strong><p>{step.detail}</p></li>)}</ol>}
              {job.error && <p className="rp-finding__note rp-finding__note--failed">{job.error}</p>}
              {job.recovery?.manual && <p className="rp-finding__manual"><strong>Recovery:</strong> {job.recovery.manual}</p>}
              <div className="rp-job__actions">
                <JobActions job={job as unknown as ActivityJob} role={role} csrfToken={csrfToken} onReview={onReview} onRetry={onRetry} />
                <Button variant="ghost" onClick={() => openActivity(job.id)}>Open in Activity</Button>
                {job.state === "failed" && <AskTechSupport csrfToken={csrfToken} about={{ jobId: job.id }} question={`Why did “${job.title}” fail, and what should I do?`} />}
              </div>
            </details>
          ))}
        </div>
      )}
    </Panel>
  );
}
