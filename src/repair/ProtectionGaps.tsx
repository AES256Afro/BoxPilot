import type { ViewName } from "../data";
import { Button, Panel } from "../ui";
import { clockTime, type ActionCenter } from "./collectors";

/** What backups and recovery do not cover yet, each with the page that covers it. */
export function ProtectionGaps({ center, unread, onNavigate }: { center: ActionCenter | null; unread: boolean; onNavigate: (view: ViewName) => void }) {
  if (!center) return unread ? <Panel title="Protection gaps" label="Protection gaps" meta="not read" /> : null;
  const gaps = center.summary;
  return (
    <Panel title="Protection gaps" label="Protection gaps"
      count={{ status: gaps.critical ? "danger" : gaps.warning ? "warning" : gaps.total ? "neutral" : "good", label: gaps.total ? String(gaps.total) : "none" }}
      meta={`checked ${clockTime(center.generatedAt)}${center.sourceStatus === "ready" ? "" : " · incomplete"}`}>
      {center.notices.length === 0 ? <p className="rp-quiet">Backups and recovery cover what they should.</p> : (
        <div className="rp-rows">
          {center.notices.map((item) => (
            <article className="rp-row" key={item.id} data-status={item.severity === "critical" ? "danger" : item.severity === "warning" ? "warning" : "neutral"}>
              <div className="rp-row__body">
                <span className="rp-row__kicker">{item.category}</span>
                <strong className="rp-row__title">{item.title}</strong>
                <p className="rp-row__text">{item.summary}</p>
                <details className="rp-more"><summary>Evidence and steps</summary><ul>{item.evidence.map((evidence) => <li key={evidence}>{evidence}</li>)}</ul><ol className="rp-row__text">{item.recommendation.steps.map((step) => <li key={step}>{step}</li>)}</ol></details>
              </div>
              <div className="rp-row__act"><Button onClick={() => onNavigate(item.recommendation.view)}>{item.recommendation.title}</Button></div>
            </article>
          ))}
        </div>
      )}
    </Panel>
  );
}
