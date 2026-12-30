import type { Status } from "../../ui";

/* The shape of GET /updates/overview (server/updates-overview.mjs), and the words for its states. */

export type RowState = "current" | "behind" | "held" | "unknown";
export interface OverviewTarget { view: string; tab?: string; app?: string }
export interface OverviewRow {
  id: string; kind: string; name: string; installed?: string | null; newest?: string | null; state: RowState; reason: string | null; security: boolean;
  /** Ubuntu's packages are counted, not versioned: how many wait, and how many more are in the rows beside it. In a repository, how many updates wait. */
  waiting?: number; securityCount?: number; elsewhere?: number;
  next: { by: "you" | "itself" | "window"; when: string | null; only: "security" | "patch" | null } | null;
  /** Held until BoxPilot itself is updated: the new version needs settings this release does not have. */
  needs?: "boxpilot";
  /** What the update window does with it (server/update-window.mjs), on or off: only on what is behind. */
  window?: { runs: boolean; from?: string; why?: string };
  /** The operation that updates it (server/updates-overview.mjs), only on what is behind and can be updated from here. */
  move?: { operationId: string; parameters: Record<string, unknown> } | null;
  /** The app's own version stays and these helper containers of it move. */
  parts?: Array<{ name: string; from: string | null; to: string | null }>;
  /** The Ubuntu packages behind a row that stands for several. */
  names?: string[];
  open: OverviewTarget; notes?: string | null; role?: string; where?: string; step?: "major" | "minor" | "patch" | null;
  /** A repository's (server/source-updates.mjs). */
  url?: string; private?: boolean; alerts?: number;
  /** Those alerts by the package they are about: one update of it fixes them all. */
  packages?: Array<{ package: string; manifest: string | null; severity: string; count: number; unfixed: number; fixedIn: string | null; development: boolean }>;
  /** Of those alerts: fixed by an update that waits, with a fix nobody made an update for, and with no fix yet. */
  alertsBy?: { waiting: number; fixable: number; unfixed: number };
  /** Dependabot's security updates: whether it makes an update for each alert that has a fix. Null when GitHub does not say. */
  fixes?: { on: boolean; paused: boolean } | null;
  /** They were turned on within the day, so the updates are on their way. */
  making?: boolean;
  /** Why the last try to change this one from here did not work, with the page to do it on. */
  problem?: { reason: string; page: string | null } | null;
  lookedAt?: string | null; merges?: boolean; setup?: "look" | "merge" | null; problemUrl?: string | null;
  /** GitHub's page where Dependabot can be told to look again. */
  lookPage?: string;
  pulls?: Array<{ number: number; title: string; url: string; package: string | null; from: string | null; to: string | null; checks: "passing" | "failing" | "pending" | "none" | null; step?: "major" | "minor" | "patch" | null; count?: number }>;
  /** A website's. */
  site?: string; hostnames?: string[]; served?: string; page?: string; deployedAt?: string | null; repository?: string | null; folder?: string | null; repositoryUrl?: string | null; repositoryBy?: "you" | "cloudflare" | "config" | "homepage" | "name" | null;
  /** The repositories that name this website's Worker, each with the file that does. */
  suggested?: Array<{ repository: string; folder: string; path: string }>;
  /** How its newest commit gets live from here; null when it is deployed from a computer. `script` is the repository's own way. */
  deploys?: "pages" | "build" | "workflow" | null; script?: string | null; connected?: boolean | null; connectable?: boolean;
  /** What its address answered, 0 for no connection. Nothing answers there. Its newest commit is not live. */
  answer?: number | null; down?: boolean; unlive?: boolean;
}
export interface OverviewGroup {
  id: string; title: string; rows: OverviewRow[]; unwatched?: Array<{ id: string; name: string; why?: string; url?: string; site?: string }>;
  readAt?: string | null; scheduled?: boolean; truncated?: boolean; lacks?: Array<{ permission: string; count: number }>; scripted?: number; repositories?: string[];
  /** The account's domains with no website. */
  unused?: Array<{ name: string; page: string | null }>;
}
export interface OverviewReport {
  groups: OverviewGroup[];
  counts: Record<RowState | "total" | "security", number>;
  catalog: { version: string | null };
  read: { lists: string | null; boxpilot: string | null; node: string | null; tools?: string | null; apps?: string | null };
  window?: { enabled: boolean; startsAt: string; endsAt: string } | null;
  /** Only in the owner's answer: the sources with no token, and whether a read of them runs now. */
  connect?: Array<"github" | "cloudflare">; running?: boolean;
  /** Whether BoxPilot has the token that may update the repositories (ADR-024). */
  writer?: boolean;
  /** Whether it has the one that may deploy the websites (ADR-025). */
  deployer?: boolean;
  generatedAt: string;
}

/** What "Update everything" starts: rows of this server, updates in repositories, repositories Dependabot should look in, and websites to deploy. */
export interface RunRequest { rows: string[]; updates: Array<{ repository: string; number: number; unchecked?: boolean; anyway?: boolean }>; setup: string[]; sites: string[] }
/** A sheet that asks for what BoxPilot lacks: a token, or a choice only the owner can make. */
export type Need = { kind: "repository-token" } | { kind: "website-token" } | { kind: "security"; names: string[] } | { kind: "connect"; sites: string[] };

interface RunItem { id: string; kind: string; name: string; where: string | null; from: string | null; to: string | null; count: number | null }
export interface RepositoryRunItem {
  repository: string; number: number; title: string; url: string | null; package: string | null; from: string | null; to: string | null; count: number; step: "major" | "minor" | "patch" | null;
  state: "waiting" | "merged" | "closed" | "failing" | "blocked" | "unchecked"; reason: string | null; page: string | null;
  /** The lines of the failed check's log that name the error, and whether the same check fails without this update. */
  log?: string | null; mayPass?: boolean;
}
export interface SiteRunItem { site: string; name: string; repository: string | null; way: "pages" | "build" | "workflow"; state: "waiting" | "done" | "failing" | "blocked"; reason: string | null; page: string | null }
/** The shape of GET /updates/run: what was started from here, on the server (update-nights.mjs) and in the repositories (repository-run.mjs). */
export interface RunStatus {
  server: { openedAt: string; closedAt: string | null; running: (RunItem & { jobId: string | null; at: string }) | null; waitingFor: string | null; stopped: string | null; stopping: boolean; wanted: RunItem[]; left: RunItem[]; done: Array<RunItem & { result: "updated" | "failed" | "not-started"; reason: string | null; jobId: string | null; at: string }> } | null;
  repositories: { open: boolean; startedAt: string; closedAt: string | null; nextAt: string | null; stopped: string | null; stopping: boolean; items: RepositoryRunItem[]; sites?: SiteRunItem[]; setup: Array<{ name: string; state: "waiting" | "done" | "blocked"; reason: string | null; url: string | null }> } | null;
}

export const stateChips: Record<RowState, { status: Status; label: string }> = {
  current: { status: "good", label: "Up to date" }, behind: { status: "warning", label: "Update available" },
  held: { status: "neutral", label: "Held back" }, unknown: { status: "unknown", label: "Could not be checked" },
};
