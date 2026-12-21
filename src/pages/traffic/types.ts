/* What GET /api/v1/site-traffic answers (server/site-traffic.mjs status()). */

export type Trend = "busier" | "quieter" | "normal" | "new";
export type HostingKind = "server" | "tunnel" | "pages" | "github" | "cloudflare" | "elsewhere" | "none";

export interface TrafficDay { date: string; requests: number; cachedRequests: number; bytes: number; cachedBytes: number; pageViews: number; visitors: number; threats: number }
export interface TrafficTotal { days: number; requests: number; bytes: number; pageViews: number; visitorsPerDay: number; threats: number; cachedShare: number | null; cachedBytesShare: number | null }
export interface TrafficHour { at: string; requests: number; bytes: number; pageViews: number; visitors: number }

export interface Site {
  id: string;
  name: string;
  hosting: { kind: HostingKind; label: string } | null;
  error: string | null;
  hasWebsite: boolean;
  lastDay: { requests: number; bytes: number; pageViews: number; cachedBytesShare: number | null; hourly: TrafficHour[] };
  /** How much of the last day came from the owner's own addresses; null when none are set or it was not read. */
  own: { requests: number; bytes: number } | null;
  yesterday: TrafficDay | null;
  today: TrafficDay | null;
  last7: TrafficTotal;
  last30: TrafficTotal;
  baseline: { days: number; requests: number; bytes: number; pageViews: number; visitors: number } | null;
  trend: Trend;
  ratio: number | null;
  daily: TrafficDay[];
  weekly: Array<{ from: string; visitorsPerDay: number; requests: number }>;
  countries: Array<{ country: string; requests: number; bytes: number }>;
  statuses: Array<{ status: string; requests: number }>;
  browsers: Array<{ browser: string; pageViews: number }>;
  paths: Array<{ path: string; requests: number; bytes: number }> | null;
}

export interface TrafficStatus {
  settings: { enabled: boolean; everyHours: number; ownAddresses: string[] };
  intervalChoices: number[];
  running: boolean;
  runningSince: string | null;
  nextAt: string | null;
  lastRun: { startedAt: string | null; finishedAt: string | null; by: string | null; error: string | null; needsPermission: string | null; lastAttempt: { startedAt: string; error: string | null; needsPermission: string | null } | null } | null;
  permission: string;
  tokenPage: string;
  today: string;
  totals: {
    sites: number;
    lastDay: { requests: number; bytes: number; pageViews: number };
    own: { requests: number; bytes: number } | null;
    last30: { requests: number; bytes: number; pageViews: number; visitorsPerDay: number; threats: number };
    busier: string[];
  };
  sites: Site[];
}

export function isTrafficStatus(value: unknown): value is TrafficStatus {
  if (!value || typeof value !== "object") return false;
  const body = value as Partial<TrafficStatus>;
  return Boolean(body.settings && typeof body.settings === "object" && Array.isArray(body.intervalChoices) && Array.isArray(body.sites) && body.totals && typeof body.totals === "object");
}
