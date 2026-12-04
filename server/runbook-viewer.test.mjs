/**
 * The runbook as a viewer reads it (audit 2026-12-03 A1.2): every field a viewer's copy must not
 * carry holds a planted marker, and no section may print one.
 */
import { describe, expect, it } from "vitest";
import { viewerRunbookSection, viewerSectionIds } from "./runbook-viewer.mjs";

const leak = (what) => `LEAK-${what}`;

function hostileFacts() {
  return {
    version: "9.9.9-test",
    server: {
      host: { hostname: "homeserver", operatingSystem: "Ubuntu 24.04 LTS", kernel: leak("kernel") },
      databasePath: `/var/lib/${leak("db")}.sqlite3`,
      roots: { appBackups: { path: `/srv/${leak("root")}` } },
      reach: { available: true, ways: [{ label: "LAN", url: `http://${leak("reach")}:8787`, scope: "home" }] },
      lan: { available: true, addresses: [{ interface: "eth0", address: leak("lan") }] },
      tailnet: { available: true, connected: true, dnsName: `${leak("tsname")}.ts.net`, address: leak("tsaddr") },
      approvalMode: "tiered",
    },
    apps: { available: true, items: [
      {
        id: "jellyfin", name: "Jellyfin", description: leak("description"),
        image: { reference: leak("image"), version: "1" }, container: "running", exposure: "lan", networkMode: "bridge",
        ports: [{ label: "Web interface", host: 8096, protocol: "tcp", reach: "lan", tailnetHttps: `https://${leak("serve")}` }],
        data: [{ label: "Media", path: `/mnt/${leak("datapath")}`, managed: false, backedUp: false, mount: { target: `/mnt/${leak("mount")}`, drive: leak("drivemount") } }],
        signIn: { note: leak("signin") }, secretNames: [leak("secretname")], env: { PASSWORD: leak("env") },
        backups: {
          available: true, protectable: true, count: 4, newestAt: "2026-09-28T03:00:00.000Z", newestArtifact: leak("artifact"), directory: `/srv/${leak("appdir")}`,
          verification: { verified: true, checkedAt: "2026-09-27T04:00:00.000Z" },
          schedules: [{ cadence: "daily at 03:00", parameters: { url: leak("appschedule") } }],
        },
      },
      { id: "cache", name: "Cache", exposure: "tailnet", networkMode: "bridge", ports: [], data: [], backups: { protectable: false } },
    ] },
    storage: {
      available: true,
      drives: [{
        name: "media", target: `/mnt/${leak("target")}`, device: `UUID=${leak("uuid")}`, fstype: "ext4", mounted: true, readOnly: false, sizeBytes: 4e12, availableBytes: 1.2e12,
        disk: `/dev/${leak("disk")}`, model: leak("model"), smart: { health: "healthy" }, holds: [leak("holds")],
      }],
      others: [{ target: `/${leak("other")}`, source: leak("othersource") }],
      shares: [{ name: "nas", kind: "smb", target: `/mnt/${leak("sharetarget")}`, source: `//${leak("sharesource")}/films`, mounted: true }],
    },
    network: {
      firewall: { available: true, installed: true, enabled: true, rules: [{ action: "allow", port: 22, comment: leak("rulecomment"), source: leak("rulesource") }], profile: { id: leak("profile") } },
      serves: { available: true, items: [{ url: `https://${leak("serveurl")}`, target: leak("servetarget"), app: "Jellyfin" }] },
      tunnel: { installed: true, running: true, name: leak("tunnelname"), published: { available: true, tunnelName: leak("tunnel"), items: [{ url: `https://${leak("public")}` }] } },
      tailscale: { advertisedRoutes: [leak("route")], exitNode: false },
    },
    backups: {
      database: {
        count: 12, latest: { at: "2026-09-28T02:00:00.000Z", drillPassed: true },
        protected: { at: "2026-09-27T02:30:00.000Z", snapshotId: leak("snapshotid"), drillPassed: true },
        repository: `/mnt/${leak("repository")}`, passwordFile: `/etc/${leak("passwordfile")}`,
      },
      snapshots: { available: true, root: `/srv/${leak("snaproot")}`, count: 3, latest: { at: "2026-09-27T01:00:00.000Z", artifact: leak("snapartifact") } },
      destinations: [
        { kind: "drive", label: leak("drivelabel"), configured: true, where: `/mnt/${leak("drivewhere")}`, mountTarget: `/mnt/${leak("drivetarget")}`, note: leak("drivenote") },
        { kind: "ssh", label: leak("sshlabel"), configured: true, where: `${leak("sshhost")}:/srv`, credential: leak("sshkey"), note: leak("sshnote") },
        { kind: "cloud", label: `Cloud storage (${leak("provider")})`, configured: true, where: leak("bucket"), credential: leak("rclone") },
      ],
    },
    automation: {
      schedules: [
        { title: "Back up application data", subject: leak("subject"), cadence: "daily at 03:00", backup: true, parameters: { id: leak("param") }, enabled: true },
        { title: "Send an HTTP request", subject: null, cadence: "Sundays at 09:00", parameters: { url: `https://${leak("hook")}` }, enabled: false },
      ],
      flows: [{ name: "Reconnect media", trigger: leak("trigger"), enabled: true, steps: [{ title: "Reconnect a drive", subject: leak("flowsubject"), parameters: { name: leak("flowparam") } }] }],
    },
    issues: { available: true, conditions: [{ family: "x", title: leak("alert") }], notices: [] },
    operations: {
      "app.backup.restore": { title: "Restore an app's backup", risk: "high", minimumRole: "owner", confirm: true },
      "host.snapshot.restore": { title: "Restore from a machine snapshot", risk: "high", confirm: true },
    },
  };
}

describe("viewerRunbookSection", () => {
  it("prints no path, address, URL, destination, parameter or alert in any section", () => {
    const facts = hostileFacts();
    for (const id of viewerSectionIds) {
      const text = viewerRunbookSection(facts, id);
      expect(text, id).toBeTruthy();
      expect(text, id).not.toMatch(/LEAK-/);
      expect(text, id).not.toMatch(/\/(?:mnt|srv|var|etc|dev)\b|https?:\/\//);
    }
  });

  it("says what a viewer needs: reach, ports, backups, drills, and the restore steps with their approvals", () => {
    const facts = hostileFacts();
    expect(viewerRunbookSection(facts, "apps")).toContain("- Jellyfin: home network; ports Web interface 8096/tcp (home network); 4 backups, newest 2026-09-28 03:00 UTC, last restore drill passed.");
    expect(viewerRunbookSection(facts, "storage")).toContain("- media: ext4, mounted, 4.0 TB, 1.2 TB free, health healthy.");
    expect(viewerRunbookSection(facts, "network")).toContain("Firewall: ufw is on, 1 rule.");
    expect(viewerRunbookSection(facts, "backups")).toMatch(/kept on a backup drive and another machine over SSH and cloud storage; where is the owner's to read/);
    const restore = viewerRunbookSection(facts, "restore");
    expect(restore).toContain("Restore from a machine snapshot (high risk, the owner's password and a typed confirmation)");
    expect(restore).toContain("- Cache: nothing to back up.");
  });

  it("answers null for a section a viewer has no copy of, and keeps a long section under its limit", () => {
    expect(viewerRunbookSection(hostileFacts(), "issues")).toBeNull();
    expect(viewerRunbookSection(hostileFacts(), "__proto__")).toBeNull();
    const many = hostileFacts();
    many.apps.items = Array.from({ length: 80 }, (_, index) => ({ ...many.apps.items[0], name: `App ${index}` }));
    const text = viewerRunbookSection(many, "apps");
    expect(text.length).toBeLessThanOrEqual(3_100);
    expect(text).toMatch(/more lines not shown\.\)$/);
  });

  it("survives facts that could not be read", () => {
    for (const id of viewerSectionIds) expect(viewerRunbookSection({}, id), id).toBeTruthy();
    expect(viewerRunbookSection({ apps: { available: false } }, "apps")).toBe("The installed apps could not be read.");
  });
});
