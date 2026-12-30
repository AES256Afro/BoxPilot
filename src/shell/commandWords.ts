import type { ViewName } from "../data";

/*
 * The command bar's own words (M33.2) and the menu's: what else people call a page, where a feature a page lists
 * is on it, and features the pages' lists do not name. Data alone, with only type imports, so the
 * platform card (scripts/platform-card.mjs, M68) reads the same words in Node that the bar searches.
 */

/**
 * The sidebar's groups, with the shorter word it shows for a page whose name is long ("Domains" for
 * Hosted domains). Here so the platform card names a page as the menu does.
 */
export const menuGroups: Array<{ title: string; areas: Array<{ id: ViewName; short?: string }> }> = [
  { title: "Overview", areas: [{ id: "home" }, { id: "ops" }, { id: "today" }] },
  { title: "Manage", areas: [{ id: "catalog", short: "Apps" }, { id: "storage" }, { id: "network" }, { id: "hosted", short: "Domains" }, { id: "firewall" }, { id: "backups" }, { id: "virtualization", short: "VMs" }] },
  { title: "Keep it running", areas: [{ id: "updates", short: "Updates" }, { id: "repairs", short: "Repair" }, { id: "logs" }, { id: "changes" }, { id: "services" }, { id: "system" }, { id: "performance", short: "Metrics" }] },
  { title: "More", areas: [{ id: "automations", short: "Automations" }, { id: "agents" }, { id: "users", short: "Users & SSH" }, { id: "github" }, { id: "audit" }, { id: "traffic", short: "Site traffic" }] },
];

/**
 * The longer names some pages went by before each took the navigation's word, and what else people
 * type for them. Search still finds the page by these.
 */
export const otherNames: Partial<Record<ViewName, string>> = {
  catalog: "App catalog",
  performance: "Performance",
  repairs: "Repair Center",
  network: "Network and DNS",
  setup: "Set up this server",
};


/** Words people type for a page that are neither its name nor in its description. */
export const pageWords: Partial<Record<ViewName, string>> = {
  firewall: "ufw ports open port block",
  network: "wifi wi-fi wireless ethernet internet lan ip",
  repairs: "help troubleshoot something is wrong not working broken fix",
  logs: "journal journalctl errors",
  users: "accounts sudo ssh keys",
  virtualization: "vm vms kvm qemu libvirt",
};


/**
 * Where a feature a page lists is on that page (the tab to open it at), and what else people call
 * it. Keyed by the page and the feature's own words in src/pageCopy.ts; the test holds every key to
 * a feature that is still listed, and every tab to one its page has.
 */
export const featureDetails: Partial<Record<ViewName, Record<string, { tab?: string; keywords?: string }>>> = {
  setup: {
    "Autoinstall files for a new server": { tab: "new", keywords: "cloud-init usb iso prepare reinstall" },
  },
  updates: {
    "Everything that is behind, in one list": { keywords: "outdated behind up to date check apps docker" },
    "Small updates by themselves at night, and what waits for you": { tab: "schedule", keywords: "maintenance window schedule nightly automatic overnight hours update window" },
    "Automatic security updates": { keywords: "unattended upgrades unattended-upgrades auto patch" },
    "Common tools with one click": { tab: "tools" },
    "Install and remove packages": { tab: "install", keywords: "apt package" },
    "Node.js, PHP and Python": { tab: "runtimes", keywords: "runtimes nodejs node npm php python end of life support" },
    "npm packages, Composer and pipx tools": { tab: "runtimes", keywords: "npm global composer pipx command line cli typescript pypi outdated" },
    "Update everything, or one row": { keywords: "update all upgrade all install all updates one click button" },
    "Check everything": { keywords: "check again refresh recheck look for updates" },
    "Merge the updates in your GitHub repositories once their checks pass": { keywords: "github dependabot security alerts token merge pull requests repos repository outdated dependencies auto merge" },
    "Whether each website runs its newest commit, and deploy it": { keywords: "cloudflare pages workers site deploy deployed live behind publish redeploy build" },
    "Turn on GitHub's security updates": { keywords: "dependabot security alerts vulnerabilities cve fixes enable" },
    "Websites that do not answer and domains with no website": { keywords: "down offline unused parked domain error 522" },
  },
  system: {
    Hostname: { tab: "time", keywords: "name rename server" },
    "Time zone and language": { tab: "time", keywords: "timezone clock date locale ntp" },
    "Swap and swappiness": { tab: "hardware", keywords: "memory ram" },
    "SSD trim": { tab: "hardware", keywords: "fstrim" },
    "Docker housekeeping": { tab: "housekeeping", keywords: "clean cleanup prune images reclaim" },
    "UPS monitoring": { tab: "power", keywords: "battery power cut outage shutdown shut down power off nut apc" },
    Schedules: { tab: "schedules", keywords: "cron crontab timers scheduled" },
    "BoxPilot update": { tab: "updates", keywords: "version release upgrade boxpilot new" },
  },
  firewall: {
    fail2ban: { tab: "bans", keywords: "brute force bans banned blocked addresses" },
  },
  storage: {
    "Disks and LVM": { tab: "drives" },
    "SMB/NFS shares with LAN discovery": { tab: "shares", keywords: "mount network drive" },
    "Snapshots with rollback": { tab: "snapshots" },
    "Mount by UUID": { tab: "mounts" },
    "Samba and NFS servers on your tailnet": { tab: "sharing" },
  },
  network: {
    "DNS listeners": { tab: "dns" },
    "Tailscale exit node": { tab: "tailnet" },
    "Subnet router": { tab: "tailnet" },
  },
  settings: {
    "Approval mode": { tab: "approvals", keywords: "risk tier password every time" },
    "Alerts: ntfy, Gotify, webhook": { tab: "notifications" },
    People: { tab: "people" },
    Password: { keywords: "change password passphrase" },
    Theme: { tab: "appearance" },
  },
};


/**
 * Features the pages' own lists do not name, or name in words nobody types. Each opens its page at
 * the tab it is on. Setup's tab is its mode (?mode=new), which the shell writes for it.
 */
export const moreFeatures: Array<{ id: string; label: string; view: ViewName; tab?: string; keywords: string }> = [
  { id: "settings:appearance", label: "Appearance", view: "settings", tab: "appearance", keywords: "look looks theme light dark mode wallpaper accent colour color rows density compact glass" },
  { id: "settings:passkeys", label: "Passkeys", view: "settings", keywords: "passkey 2fa two-factor two factor mfa webauthn security key fingerprint face id touch id" },
  { id: "settings:recovery-codes", label: "Recovery codes", view: "settings", keywords: "recovery code backup codes locked out lost passkey" },
  { id: "settings:sessions", label: "Sessions: where you're signed in", view: "settings", keywords: "session devices browsers sign out everywhere else" },
  { id: "settings:notifications", label: "Notifications", view: "settings", tab: "notifications", keywords: "notification alerts ntfy gotify webhook quiet hours weekly report watch list" },
  { id: "settings:heartbeat", label: "Heartbeat", view: "settings", tab: "notifications", keywords: "ping dead man's switch server is down monitor uptime" },
  { id: "settings:people", label: "Invite someone, or change a role", view: "settings", tab: "people", keywords: "roles invite add user operator viewer owner disable account people" },
  { id: "settings:app-access", label: "Who uses which app", view: "settings", tab: "people", keywords: "access per app launcher home tiles allowed people sign in rule restrict hide" },
  { id: "settings:family", label: "Family status page", view: "settings", tab: "people", keywords: "family house household status uptime share link is it down everything up kids" },
  { id: "settings:sso", label: "Single sign-on", view: "settings", tab: "sso", keywords: "sso oidc sign in with boxpilot apps login" },
  { id: "settings:credentials", label: "Credentials", view: "settings", tab: "credentials", keywords: "secret secrets token tokens api key keys password stored" },
  { id: "system:hardware", label: "Hardware", view: "system", tab: "hardware", keywords: "memory ram swap ssd trim processor cpu" },
  { id: "system:power", label: "Power: UPS, watchdog, after a power cut", view: "system", tab: "power", keywords: "shutdown shut down power off outage battery wake" },
  { id: "system:watchdog", label: "Watchdog", view: "system", tab: "power", keywords: "hang frozen reset hardware" },
  { id: "system:space", label: "Free up space", view: "system", tab: "housekeeping", keywords: "free space clean cleanup disk full reclaim housekeeping delete old" },
  { id: "storage:files", label: "Files on a drive", view: "storage", tab: "drives", keywords: "open browse folder delete remove files free up room space largest trash empty" },
  { id: "storage:sharing", label: "File sharing", view: "storage", tab: "sharing", keywords: "nas windows mac smb samba nfs network drive share a folder recycle bin" },
  { id: "storage:health", label: "Drive health (SMART)", view: "storage", tab: "drives", keywords: "s.m.a.r.t disk failing temperature hours hdd ssd" },
  { id: "network:vpn", label: "VPN", view: "network", tab: "vpn", keywords: "wireguard openvpn provider exit tunnel kill switch" },
  { id: "network:router", label: "Router", view: "network", tab: "router", keywords: "gateway port forwarding dhcp" },
  { id: "network:address", label: "BoxPilot's address and HTTPS", view: "network", keywords: "url port lan reach ssl tls certificate trust encrypted" },
  { id: "firewall:rules", label: "Firewall rules", view: "firewall", tab: "rules", keywords: "ufw allow deny port open close" },
  { id: "automations:schedules", label: "Scheduled automations", view: "automations", tab: "schedules", keywords: "cron timer recurring every day week" },
];
