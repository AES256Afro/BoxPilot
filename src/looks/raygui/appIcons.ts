import type { PixelIconName } from "./iconPaths";

/** raygui has no picture of any one app, so an app is drawn by its catalog category. */
const categoryIcons: Record<string, PixelIconName> = {
  AI: "speech",
  Administration: "tools",
  Backup: "suitcase",
  Books: "notebook",
  Communication: "mailbox",
  DNS: "shield",
  Developer: "code",
  Files: "folder",
  Finance: "coin",
  Games: "one-up",
  "Home automation": "house",
  Household: "label",
  Knowledge: "notes",
  Media: "film",
  "Media automation": "down",
  Monitoring: "heart",
  Network: "link-multi",
  Photos: "photo",
  Productivity: "clock",
  Security: "key",
};

export const iconForCategory = (category: string): PixelIconName => categoryIcons[category] ?? "four-boxes";
