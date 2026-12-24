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
  open: OverviewTarget; notes?: string | null; role?: string; where?: string; step?: "major" | "minor" | "patch" | null;
  /** A repository's (server/source-updates.mjs). */
  url?: string; private?: boolean; alerts?: number; lookedAt?: string | null; merges?: boolean; setup?: "look" | "merge" | null; problemUrl?: string | null;
  pulls?: Array<{ number: number; title: string; url: string; package: string | null; from: string | null; to: string | null; checks: "passing" | "failing" | "pending" | "none" | null }>;
  /** A website's. */
  site?: string; hostnames?: string[]; served?: string; page?: string; deployedAt?: string | null; repository?: string | null; repositoryUrl?: string | null; repositoryBy?: "you" | "cloudflare" | "homepage" | "name" | null;
}
export interface OverviewGroup {
  id: string; title: string; rows: OverviewRow[]; unwatched?: Array<{ id: string; name: string; why?: string; url?: string; site?: string }>;
  readAt?: string | null; scheduled?: boolean; truncated?: boolean; lacks?: Array<{ permission: string; count: number }>; scripted?: number; repositories?: string[];
}
export interface OverviewReport {
  groups: OverviewGroup[];
  counts: Record<RowState | "total" | "security", number>;
  catalog: { version: string | null };
  read: { lists: string | null; boxpilot: string | null; node: string | null; tools?: string | null; apps?: string | null };
  window?: { enabled: boolean; startsAt: string; endsAt: string } | null;
  /** Only in the owner's answer: the sources with no token, and whether a read of them runs now. */
  connect?: Array<"github" | "cloudflare">; running?: boolean;
  generatedAt: string;
}

export const stateChips: Record<RowState, { status: Status; label: string }> = {
  current: { status: "good", label: "Up to date" }, behind: { status: "warning", label: "Update available" },
  held: { status: "neutral", label: "Held back" }, unknown: { status: "unknown", label: "Could not be checked" },
};
