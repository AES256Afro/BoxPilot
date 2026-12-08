import { Notice, Tag } from "../../ui";
import { settingText, type DryRun } from "./flows";

/*
 * A dry run (M64), as both the builder and a saved automation's card show it: whether it would run,
 * what would refuse it before it starts, and per step what it is, what it reads and when it is
 * skipped, with the step that would stop it marked. Nothing in it was staged or run.
 */

export function DryRunReport({ report }: { report: DryRun }) {
  const stopping = report.steps.filter((step) => step.problem).length;
  const verdict = report.wouldRun
    ? `All ${report.steps.length === 1 ? "1 step" : `${report.steps.length} steps`} would run`
    : stopping ? `${stopping === 1 ? "1 step" : `${stopping} steps`} would stop it` : "It would not run";
  return (
    <section className="automations-dry" aria-label={`Dry run of ${report.name}`}>
      <p className="automations-dry__verdict ui-marked" data-status={report.wouldRun ? "good" : "danger"}><span className="ui-mark" aria-hidden="true" />{verdict}</p>
      {report.refusals.length > 0 && (
        <Notice tone="warning" title="Before any step, the run would be refused">
          <ul className="automations-dry__refusals">{report.refusals.map((refusal) => <li key={refusal}>{refusal}</li>)}</ul>
        </Notice>
      )}
      <ol className="automations-dry__steps">
        {report.steps.map((step) => (
          <li key={step.step} className="automations-dry__step ui-marked" data-status={step.problem ? "danger" : undefined}>
            <div className="automations-dry__head">
              <span className="automations-step__index">{step.step}</span>
              <strong>{step.title}</strong>
              {step.risk && <Tag tier={step.risk} />}
            </div>
            {step.problem && <p className="automations-dry__problem">Would stop the run: {step.problem}.</p>}
            {step.condition && <p className="automations-dry__line">Runs only when <code>{step.condition.value}</code>{step.condition.equals !== undefined ? <> is <code>{settingText(step.condition.equals)}</code></> : " is set"}.</p>}
            {step.fillsIn.length > 0 && <p className="automations-dry__line">Filled in when it runs, from {step.reads.length ? step.reads.join(", ") : "an earlier step"}: {step.fillsIn.join(", ")}.</p>}
            <p className="automations-dry__line">{step.onFailure === "continue" ? "If it fails, the run keeps going" : "If it fails, the run stops here"}{step.retry ? `, after ${step.retry === 1 ? "1 more try" : `${step.retry} more tries`}` : ""}.</p>
          </li>
        ))}
      </ol>
      <p className="automations-quiet">Nothing was staged or run. Each step is checked again when it really runs, with the server as it is then.</p>
    </section>
  );
}
