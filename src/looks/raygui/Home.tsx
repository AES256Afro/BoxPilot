import { useMemo, useState } from "react";
import { openActivity, openNotifications } from "../../activityEvents";
import { countOf, sentenceList, type ViewName } from "../../data";
import { AppSheet } from "../../home/AppSheet";
import { backupGlance } from "../../home/backupGlance";
import { appsForYou, useFacts, valuesOf } from "../../home/facts";
import { greeting, loadStatus, mountName, mountStatus, relativeTime, shortCpu, size } from "../../home/format";
import type { HomeProps } from "../../home/Home";
import { smartSummary, upsSummary } from "../../home/hostFacts";
import { NeedRow } from "../../home/NeedRow";
import { appHealth, buildNeeds, verdictFor, verdictSources, type Need } from "../../home/needs";
import { usePerformance } from "../../home/Ops";
import { useCheckAgain } from "../../home/useCheckAgain";
import { JustFixed, justFixedOf, useNeedActions } from "../../home/useNeedActions";
import { AreaIcon, BellIcon, PlusIcon } from "../../shell/areaIcons";
import { useOperation } from "../../shell/ApproveDialog";
import { TopBarSlot } from "../../shell/TopBarSlot";
import { Button, Panel, type Status } from "../../ui";
import { iconForCategory } from "./appIcons";
import { PixelIcon } from "./PixelIcon";
import "./home.css";

/*
 * Home in the raygui look (M120): windows with a title bar, as raygui's GuiWindowBox draws them.
 * What needs you, the apps and what can wait are on the left; the system's meters and the backups
 * are on the right. It reads the same facts as every Home, lists the same needs (buildNeeds), and
 * starts every fix through the approval dialog at its tier. The controls themselves are the skin's.
 */

interface Meter { key: string; label: string; value: string; percent: number | null; note: string; status: Status; view: ViewName }

export default function RayguiHome({ csrfToken, role, onNavigate, now = Date.now }: HomeProps) {
  const { facts, refresh, accept } = useFacts();
  const clock = now();
  const values = useMemo(() => valuesOf(facts), [facts]);
  const needs = buildNeeds(values, { now: clock, role });
  const performance = usePerformance(5000, now).value;
  const { start, dialog } = useOperation(csrfToken, () => refresh());
  const { act, runs: fixRuns, remembered, dialog: needDialog } = useNeedActions({ csrfToken, refresh, accept, navigate: onNavigate });
  const again = useCheckAgain(({ fresh }) => refresh(undefined, { fresh }), { csrfToken, healthCheckedAt: facts.watch.value?.checkedAt });
  const [sheetFor, setSheetFor] = useState<string | null>(null);

  const inventory = values.inventory;
  const hostname = inventory?.hostname ?? "This server";
  const checking = verdictSources.some(([key]) => facts[key].state === "idle" || facts[key].state === "loading");
  const unread = verdictSources.filter(([key]) => facts[key].state === "failed").map(([, words]) => words);
  const verdict = verdictFor(needs, { hostname, checking, unread });
  const urgent = needs.filter((need) => need.severity !== "neutral");
  const waiting = needs.filter((need) => need.severity === "neutral");

  const catalog = values.catalog;
  const apps = appsForYou(catalog?.apps);
  const protectionById = new Map((values.protection ?? []).map((entry) => [entry.id, entry]));
  const cells = apps.map((app) => ({ app, health: appHealth(app, protectionById.get(app.id), clock) }));
  const unwell = cells.filter(({ health }) => health.status === "warning" || health.status === "danger").length;
  const sheetApp = sheetFor ? apps.find((app) => app.id === sheetFor) ?? null : null;

  const open = (need: Need) => (need.jobId ? openActivity(need.jobId) : need.id === "unannounced" ? openNotifications() : onNavigate(need.view, need.appId && need.view === "catalog" ? { app: need.appId } : undefined));
  const row = (need: Need) => {
    const app = need.appId ? apps.find((one) => one.id === need.appId) : undefined;
    return <NeedRow key={need.id} need={need} onOpen={open} onAct={act} run={need.finding ? fixRuns[need.finding.id] : undefined}
      icon={app ? <PixelIcon name={iconForCategory(app.category)} /> : <AreaIcon view={need.view} />} />;
  };

  const cpu = performance?.cpu.usagePercent ?? inventory?.loadPercent ?? null;
  const memoryUsed = performance?.memory.usedBytes ?? inventory?.memoryUsed ?? null;
  const memoryTotal = performance?.memory.totalBytes ?? inventory?.memoryTotal ?? null;
  const memoryPercent = performance?.memory.usedPercent ?? inventory?.memoryPercent ?? null;
  const ups = inventory?.ups?.configured ? inventory.ups : null;
  const meters: Meter[] = inventory ? [
    { key: "cpu", label: "Processor", value: cpu === null ? "Not read" : `${Math.round(cpu)}%`, percent: cpu, note: `Load ${inventory.load1.toFixed(2)} on ${countOf(inventory.cpuCount, "core")}`, status: loadStatus(cpu, 80, 95), view: "performance" },
    { key: "memory", label: "Memory", value: size(memoryUsed), percent: memoryPercent, note: `of ${size(memoryTotal)}${memoryPercent === null ? "" : `, ${memoryPercent}%`}`, status: loadStatus(memoryPercent, 85, 95), view: "performance" },
    ...inventory.mounts.slice(0, 3).map((mount): Meter => ({ key: mount.target, label: mountName(mount.target), value: mount.percent === null ? "Not read" : `${mount.percent}%`, percent: mount.percent, note: mount.total === null ? "Size not known" : `${size(mount.used)} of ${size(mount.total)}`, status: mountStatus(mount), view: "storage" })),
  ] : [];
  const power = ups ? upsSummary(ups) : null;

  const glance = backupGlance(values, { protection: facts.protection.state, offBox: facts.offBox.state, database: facts.database.state }, clock);
  const lastDrill = apps.flatMap((app) => (app.drill?.checkedAt ? [app.drill] : [])).sort((a, b) => (b.checkedAt ?? "").localeCompare(a.checkedAt ?? ""))[0] ?? null;
  const drives = inventory ? smartSummary(inventory.smart) : null;
  const backups: Array<{ label: string; value: string; caption?: string; status: Status }> = [
    { label: "Apps backed up", ...glance.apps },
    { label: "Off this server", ...glance.offBox },
    { label: "BoxPilot database", ...glance.database },
    { label: "Restore drill", value: lastDrill ? `${lastDrill.verified ? "Passed" : "Failed"} ${relativeTime(lastDrill.checkedAt, clock) ?? ""}`.trim() : catalog ? "None yet" : "—", status: lastDrill && !lastDrill.verified ? "danger" : "neutral" },
    { label: "Drive health", value: drives?.label ?? "—", status: drives?.status ?? "unknown" },
  ];

  return (
    <div className="raygui-home">
      {dialog}
      {needDialog}
      <TopBarSlot>
        <div className="cc-crumb ui-crumb">
          <AreaIcon view="virtualization" />
          <span className="cc-crumb__host">{inventory?.hostname ?? "boxpilot"}</span>
          {inventory && <span className="cc-kv">{inventory.operatingSystem}</span>}
        </div>
      </TopBarSlot>

      <header className="raygui-head">
        <div className="raygui-head__words">
          <h1 className="raygui-head__hello">{greeting(clock)}.</h1>
          <p className="raygui-head__verdict">{verdict.sentence}</p>
        </div>
        {again.said}
        <Button busy={again.checking} onClick={again.run}>{again.checking ? "Checking…" : "Check again"}</Button>
      </header>

      <div className="raygui-columns">
        <div className="raygui-column">
          <Panel label="What needs you" title={<><BellIcon />What needs you</>} meta={urgent.length || !checking ? <b data-status={urgent.length ? "warning" : undefined}>{urgent.length}</b> : undefined}>
            {urgent.length === 0 && <p className="raygui-quiet">{checking ? "Reading this server…" : unread.length ? "Nothing wrong in what could be read." : "Nothing needs you right now."}</p>}
            {urgent.length > 0 && <ul className="need-list">{urgent.map(row)}</ul>}
            <JustFixed findings={justFixedOf(needs, remembered, fixRuns)} runs={fixRuns} className="raygui-quiet" />
            {unread.length > 0 && <p className="raygui-quiet">BoxPilot could not read {sentenceList(unread)}, so this list may be missing something.</p>}
          </Panel>

          <Panel label="Apps" title={<><AreaIcon view="catalog" />Apps</>} meta={catalog?.liveKnown ? `${apps.length} installed${unwell ? `, ${unwell} need a look` : ""}` : undefined}>
            {facts.catalog.state === "failed" && <p className="raygui-quiet">Which apps are installed could not be read. <Button onClick={() => refresh(["catalog"])}>Try again</Button></p>}
            {catalog && !catalog.liveKnown && <p className="raygui-quiet">Docker did not say which apps are installed. Apps has the details.</p>}
            <ul className="raygui-apps">
              {cells.map(({ app, health }) => {
                const flagged = health.status === "warning" || health.status === "danger";
                return (
                  <li key={app.id}>
                    <button type="button" className="raygui-app" data-status={health.status} aria-label={`${app.name}, ${health.label}`} onClick={() => setSheetFor(app.id)}>
                      <PixelIcon name={iconForCategory(app.category)} />
                      <span className="raygui-app__words"><span className="raygui-app__name">{app.name}</span><span className="raygui-app__state">{health.label}</span></span>
                      {flagged && <PixelIcon name="warning" />}
                    </button>
                  </li>
                );
              })}
              <li>
                <button type="button" className="raygui-app" onClick={() => onNavigate("catalog")}>
                  <PlusIcon />
                  <span className="raygui-app__words"><span className="raygui-app__name">Add an app</span><span className="raygui-app__state">{catalog ? `${catalog.total} in the catalog` : "From the catalog"}</span></span>
                </button>
              </li>
            </ul>
          </Panel>

          {waiting.length > 0 && (
            <Panel label="Can wait" title={<><PixelIcon name="info" />Can wait</>} meta={waiting.length}>
              <ul className="need-list">{waiting.map(row)}</ul>
            </Panel>
          )}
        </div>

        <div className="raygui-column">
          <Panel label="System" title={<><AreaIcon view="system" />System</>} meta={inventory ? shortCpu(inventory.cpuModel) : undefined}>
            {!inventory && <p className="raygui-quiet">{facts.inventory.state === "failed" ? "The server's figures could not be read." : "Reading the server's figures…"}</p>}
            {meters.map((meter) => (
              <button key={meter.key} type="button" className="raygui-meter" data-status={meter.status} onClick={() => onNavigate(meter.view)}>
                <span className="raygui-meter__label">{meter.label}</span>
                <span className="raygui-meter__value">{meter.value}</span>
                <span className="raygui-meter__bar" aria-hidden="true"><i style={{ width: `${Math.max(0, Math.min(100, meter.percent ?? 0))}%` }} /></span>
                <span className="raygui-meter__note">{meter.note}</span>
              </button>
            ))}
            {power && <p className="raygui-quiet" data-status={power.status}>UPS {power.label}</p>}
          </Panel>

          <Panel label="Backups" title={<><AreaIcon view="backups" />Backups</>} actions={<Button variant="ghost" onClick={() => onNavigate("backups")}>Open</Button>}>
            <dl className="raygui-facts">
              {backups.map((fact) => (
                <div key={fact.label} data-status={fact.status}>
                  <dt>{fact.label}</dt>
                  <dd title={fact.caption}>{fact.value}{fact.caption && <span className="ui-visually-hidden">. {fact.caption}</span>}</dd>
                </div>
              ))}
            </dl>
          </Panel>
        </div>
      </div>

      {sheetApp && <AppSheet app={sheetApp} protection={protectionById.get(sheetApp.id)} now={clock} role={role} onClose={() => setSheetFor(null)} onNavigate={onNavigate} onStart={start} />}
    </div>
  );
}
