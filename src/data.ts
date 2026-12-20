export type ViewName =
  | "home"
  | "ops"
  | "today"
  | "updates"
  | "catalog"
  | "services"
  | "system"
  | "automations"
  | "agents"
  | "performance"
  | "users"
  | "firewall"
  | "storage"
  | "network"
  | "hosted"
  | "audit"
  | "traffic"
  | "repairs"
  | "virtualization"
  | "backups"
  | "github"
  | "logs"
  | "changes"
  | "settings"
  | "setup";

/**
 * Every page, in the order the dock and the command bar list them. Home and Ops are the two views
 * the top bar switches between (ADR-004); the rest are the admin areas in the dock and the rail.
 * The Classic overview Home replaced is gone (M33.8): Home and Ops show everything it did. The
 * screenshot and sweep scripts read this list, so a page added here is photographed and swept.
 */
export const navItems: Array<{ id: ViewName; label: string; short: string }> = [
  { id: "home", label: "Home", short: "HM" },
  { id: "ops", label: "Ops", short: "OP" },
  { id: "today", label: "Today", short: "TD" },
  { id: "updates", label: "Updates & packages", short: "UP" },
  { id: "catalog", label: "Apps", short: "AC" },
  { id: "services", label: "Services", short: "SV" },
  { id: "system", label: "System", short: "SY" },
  { id: "automations", label: "Automations", short: "AU" },
  { id: "agents", label: "Agents", short: "AG" },
  { id: "performance", label: "Metrics", short: "PF" },
  { id: "users", label: "Users & SSH", short: "US" },
  { id: "firewall", label: "Firewall", short: "FW" },
  { id: "storage", label: "Storage", short: "SG" },
  { id: "network", label: "Network", short: "NW" },
  { id: "hosted", label: "Hosted domains", short: "HD" },
  { id: "audit", label: "Audit", short: "AD" },
  { id: "traffic", label: "Site traffic", short: "TR" },
  { id: "repairs", label: "Repair", short: "RX" },
  { id: "virtualization", label: "Virtual Machines", short: "VM" },
  { id: "backups", label: "Backups", short: "BK" },
  { id: "github", label: "GitHub", short: "GH" },
  { id: "logs", label: "Logs", short: "LG" },
  { id: "changes", label: "Changes", short: "CH" },
  { id: "settings", label: "Settings", short: "ST" },
];

/** The name a page is known by in the navigation, for anything that has to talk about a page. */
export const viewLabel = (view: ViewName): string => navItems.find((item) => item.id === view)?.label ?? String(view);

/**
 * A list as a person would say it: "exports, recoveries and retention", not
 * "exports, recoveries, retention". Used wherever a sentence names several things it could not do.
 */
export const sentenceList = (items: string[]): string =>
  new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(items);

/**
 * A count with its noun agreed: "1 day", "3 days", "1 copy", "3 copies". Written out because the
 * Backups page told people their data had been copied off "1 days ago", and because the irregular
 * ones (copy/copies) read badly as an inline ternary.
 */
export const countOf = (count: number, singular: string, plural = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : plural}`;
