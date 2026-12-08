import { useEffect, useState, type ReactNode } from "react";
import { openActivity, openNotifications } from "../../activityEvents";
import { countOf, sentenceList, type ViewName } from "../../data";
import { useFacts } from "../../home/facts";
import { useJobHistory, useMergedJobs } from "../../home/jobHistory";
import { useCheckAgain } from "../../home/useCheckAgain";
import { NeedRow } from "../../home/NeedRow";
import type { Need } from "../../home/needs";
import { JustFixed, justFixedOf, useNeedActions } from "../../home/useNeedActions";
import { connected, useConnection } from "../../pwa/connection";
import { readLastKnown, saveLastKnown } from "../../pwa/lastKnown";
import { pushSupport, thisDeviceId } from "../../pwa/push";
import { runningInstalled } from "../../pwa/register";
import type { Job } from "../../operations";
import { onRefresh } from "../../shell/refresh";
import { Button, Facts, MetricStrip, MetricTile, Notice, PageHeader, Panel, RelativeTime, StatusChip } from "../../ui";
import { AgentsGlance } from "../agents/AgentsGlance";
import { SinceLooked } from "../changes/SinceLooked";
import { AppGlancePanel, useAppGlances } from "./AppGlances";
import { offlineCopy, todayModel, type RanGroup, type TodayModel } from "./today";
import "./today.css";

/*
 * Today (M25.3): the phone's start page, and in the dock everywhere. One column on a phone, read top
 * to bottom: what waits for the owner's approval (each opens the ordinary approval dialog, at its
 * own tier, with its own password or typed confirmation), what else needs a look, a card for each
 * app the server reads for Today (M51: BaselineWatch's baselines and threats), the agents' morning
 * digest, what ran overnight, and whether the backups are off this server and current.
 *
 * It reads nothing Home and Ops do not: the same facts, the same needs, the same backup glance. What
 * it showed last is kept on this device for a day (src/pwa/lastKnown.ts), for the account that saw
 * it, so a phone that cannot reach BoxPilot still shows it - marked as not live, with no buttons.
 */

export interface TodayPageProps {
  csrfToken: string;
  role: string;
  /** The signed-in account, whose last known state this is. */
  accountId: string | null;
  onNavigate: (view: ViewName, options?: { app?: string; tab?: string }) => void;
  now?: () => number;
}

const shownAttention = 5;

export default function TodayPage({ csrfToken, role, accountId, onNavigate, now = Date.now }: TodayPageProps) {
  const { facts, refresh, accept } = useFacts();
  const connection = useConnection();
  const reachable = connected(connection);
  const { jobs: history, state: historyState, reload } = useJobHistory();
  useEffect(() => onRefresh(reload), [reload]);
  const jobs = useMergedJobs(history, facts.jobs.value ?? noJobs);
  const clock = now();
  const live = todayModel(facts, jobs, { now: clock, role, history: historyState });
  const { act, runs, remembered, dialog } = useNeedActions({ csrfToken, refresh, accept, navigate: onNavigate });
  const [allAttention, setAllAttention] = useState(false);
  // Apps the server reads for Today (M51): one card each, read with the page and again on Check again.
  const { glances, unread: glancesUnread, reload: reloadGlances } = useAppGlances();

  // Kept for offline reads once everything has been read, and only while BoxPilot is answering.
  const liveKey = JSON.stringify(offlineCopy(live));
  useEffect(() => {
    if (reachable && !live.checking) saveLastKnown(accountId, "today", JSON.parse(liveKey) as TodayModel);
  }, [accountId, liveKey, reachable, live.checking]);

  const kept = !reachable ? readLastKnown<TodayModel>(accountId, "today", clock) : null;
  const model = kept?.value ?? live;
  const stale = Boolean(kept);
  const keptAt = kept ? new Date(kept.savedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null;

  const open = (need: Need) => (need.jobId ? openActivity(need.jobId) : need.id === "unannounced" ? openNotifications() : onNavigate(need.view, need.appId && need.view === "catalog" ? { app: need.appId } : undefined));
  const runOf = (need: Need) => (need.finding ? runs[need.finding.id] : undefined);
  const attention = allAttention ? model.attention : model.attention.slice(0, shownAttention);
  const approvals = model.approvals.length;
  // A copy kept before M88 has no read states: what it kept had been read.
  const approvalsState = model.approvalsState ?? "ready";
  const ranState = model.ranState ?? "ready";
  const unread = model.unread ?? [];
  // Fixed from here and gone from the list since: said once, under it, as Home says it (M88).
  const justFixed = stale ? [] : justFixedOf(live.attention, remembered, runs);
  // The same "Check again" as Home and Ops, with something to show for the click (M49): on a phone,
  // "Refresh" read everything again in the background and looked ignored.
  const again = useCheckAgain(async ({ fresh }) => { reload(); await Promise.all([refresh(undefined, { fresh }), reloadGlances()]); }, { csrfToken, healthCheckedAt: facts.watch.value?.checkedAt });
  const readJobsAgain = () => { reload(); void refresh(); };

  return (
    <div className="today-page cc" data-density="compact">
      {dialog}
      <PageHeader
        title="Today"
        status={{ status: stale ? "unknown" : model.verdict.status, label: stale ? "Not live" : model.verdict.label }}
        summary={model.verdict.sentence}
        meta={stale ? <>as BoxPilot said it at <b>{keptAt}</b></> : undefined}
        actions={<>{again.said}<Button variant="ghost" busy={again.checking} onClick={again.run}>{again.checking ? "Checking…" : "Check again"}</Button></>}
        about="The morning glance: what waits for your approval, what ran overnight, and whether the backups are off this server and current. Kept on this device for a day so it can be read without a connection."
      />

      {/* The installed app on a phone that could have approval pushes and has not (M25.2). */}
      {!stale && (role === "owner" || role === "operator") && runningInstalled() && pushSupport() === "supported" && !thisDeviceId() && (
        <Notice tone="info" title="Get approvals on this phone" action={<Button onClick={() => openNotifications()}>Set up</Button>}>
          A push when a job waits for you; tapping it opens the approval here, at its own tier.
        </Notice>
      )}

      {stale && (
        <Notice tone="warning" title="Not live">
          This is what BoxPilot said at {keptAt}. Approvals and fixes need BoxPilot to answer; they come back when it does.
        </Notice>
      )}

      <div className="today-grid">
        {!stale && <SinceLooked csrfToken={csrfToken} onNavigate={onNavigate} now={now} />}
        <Panel className={approvals === 0 && approvalsState === "ready" ? "today-approvals today-approvals--none" : "today-approvals"} title="Waiting for approval" count={approvals ? { status: "warning", label: String(approvals) } : undefined}>
          {approvals > 0
            ? <ul className="need-list">{model.approvals.map((need) => <NeedRow key={need.id} need={need} onOpen={open} onAct={stale ? () => undefined : act} tier="lead" />)}</ul>
            // Not "nothing is waiting" before the jobs are read, nor after they could not be (M88).
            : approvalsState === "ready" ? <p className="today-quiet">Nothing is waiting for your approval.</p>
              : approvalsState === "reading" ? <p className="today-quiet">Reading…</p>
                : <JobsUnread title="Approvals could not be read" retry={stale ? null : readJobsAgain}>BoxPilot could not list the jobs, so one waiting for you would not show here.</JobsUnread>}
        </Panel>

        <Panel className="today-attention" title="Needs a look" count={model.attention.length ? { status: model.attention.some((need) => need.severity === "danger") ? "danger" : "warning", label: String(model.attention.length) } : undefined}
          meta={model.canWait ? `${model.canWait} more can wait` : undefined}>
          {model.attention.length === 0
            ? <p className="today-quiet">{model.checking ? "Reading this server…" : unread.length ? "Nothing wrong in what could be read." : "Nothing needs a look."}</p>
            : <ul className="need-list">{attention.map((need) => <NeedRow key={need.id} need={need} onOpen={open} onAct={stale ? () => undefined : act} run={runOf(need)} />)}</ul>}
          <JustFixed findings={justFixed} runs={runs} className="today-fixed" />
          {unread.length > 0 && <p className="today-unread"><StatusChip status="unknown">Not read</StatusChip><span>BoxPilot could not read {sentenceList(unread)}, so this list may be missing something.</span></p>}
          {(model.attention.length > shownAttention || model.canWait > 0) && (
            <div className="today-more">
              {model.attention.length > shownAttention && <Button variant="ghost" aria-expanded={allAttention} onClick={() => setAllAttention((value) => !value)}>{allAttention ? "Show fewer" : `Show all ${model.attention.length}`}</Button>}
              {model.canWait > 0 && <Button variant="ghost" onClick={() => onNavigate("home")}>What can wait, on Home</Button>}
            </div>
          )}
        </Panel>

        {!stale && glancesUnread && (
          <Notice tone="warning" title="The apps' figures could not be read" action={<Button onClick={() => void reloadGlances()}>Try again</Button>}>
            {glances.length ? "The cards below are from the last time they were read." : "An app with figures for this page shows them here once they can be read."}
          </Notice>
        )}
        {!stale && glances.map((glance) => <AppGlancePanel key={glance.app} glance={glance} apps={facts.catalog.value?.apps ?? []} clock={clock} />)}

        {!stale && <AgentsGlance variant="ops" role={role} onOpen={() => onNavigate("agents")} now={now} />}

        <Panel className="today-ran" title="What ran" meta={model.window.label}>
          {model.ran.length > 0 ? model.ran.map((group) => <RanList key={group.kind} group={group} clock={clock} />)
            : ranState === "ready" ? <p className="today-quiet">Nothing ran {model.window.label}.</p>
              : ranState === "reading" ? <p className="today-quiet">Reading…</p>
                : <JobsUnread title="What ran could not be read" retry={stale ? null : readJobsAgain}>BoxPilot could not list the jobs, so this panel cannot say what ran.</JobsUnread>}
        </Panel>

        <Panel className="today-backups" title="Backups" padded>
          <MetricStrip label="Backups at a glance" minTile="9.5rem">
            <MetricTile label="Off this server" {...model.backups.offBox} onSelect={() => onNavigate("backups")} />
            <MetricTile label="Apps backed up" {...model.backups.apps} onSelect={() => onNavigate("backups")} />
            <MetricTile label="BoxPilot's database" {...model.backups.database} onSelect={() => onNavigate("backups")} />
          </MetricStrip>
        </Panel>
      </div>
    </div>
  );
}

const noJobs: Job[] = [];

/** A panel whose jobs could not be read: said, with a way to read them again. */
function JobsUnread({ title, retry, children }: { title: string; retry: (() => void) | null; children: ReactNode }) {
  return <Notice tone="warning" title={title} action={retry ? <Button onClick={retry}>Try again</Button> : undefined}>{children}</Notice>;
}

function RanList({ group, clock }: { group: RanGroup; clock: number }) {
  const total = group.completed + group.failed + (group.dismissed ?? 0) + group.running;
  return (
    <section className="today-group" aria-label={group.label}>
      <h3 className="today-group__title">
        {group.label}
        <Facts as="span">
          <b>{group.completed}</b> done{group.failed ? <> · <b>{group.failed}</b> failed</> : null}{group.dismissed ? <> · <b>{group.dismissed}</b> dismissed</> : null}{group.running ? <> · <b>{group.running}</b> running</> : null}
        </Facts>
      </h3>
      <ul className="today-runs">
        {group.jobs.map((job) => (
          <li key={job.id} className="today-run" data-status={job.status}>
            {/* The whole row opens the job in Activity: one target, as tall as a finger needs. */}
            <button type="button" className="today-run__open" onClick={() => openActivity(job.id)}>
              <span className="today-run__words">
                <span className="today-run__title">{job.title}</span>
                {job.target && <span className="today-run__target">{job.target}</span>}
              </span>
              <span className="today-run__meta">
                <StatusChip status={job.status}>{job.label}</StatusChip>
                <RelativeTime at={job.at} now={clock} />
              </span>
            </button>
          </li>
        ))}
      </ul>
      {group.jobs.length < total && (
        <p className="today-group__rest">{countOf(total - group.jobs.length, "more job")} in Activity. <Button variant="ghost" onClick={() => openActivity()}>Open Activity</Button></p>
      )}
    </section>
  );
}
