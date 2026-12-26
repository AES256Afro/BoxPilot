# BoxPilot

BoxPilot is a web control panel for an Ubuntu server you own. It installs self-hosted apps, keeps the system and the apps updated and backed up, watches the hardware, and offers the fix when something breaks. After one install command, the day-to-day work is done from a browser or a phone.

![Home: the machine's numbers, the installed apps with their health, today's jobs, and an inbox of fixes marked by risk](docs/screenshots/overview.jpg)

Try it without installing: the [demo](https://boxpilot.getnerp.com/) is the real interface on made-up data. The bar at its bottom switches between three made-up servers (one in use, one with nothing set up, one with problems) and between all fourteen looks. Every approval there is refused, so nothing runs. The [presentation demo](https://getnerp.com/guides/boxpilot/) walks through the main pages.

*Pictures show the real interface on made-up data, in the Command Center look and light mode. The demo opens in the Raygui look. A new install starts in the Home + Ops look. All fourteen looks are under [Looks](#looks), and most pictures have an "in every look" gallery below them.*

## What it is

BoxPilot is a program on stock Ubuntu Server, not an operating system of its own. It is for one person or a household running a server at home, on a spare PC, a mini PC, or a rack machine.

One computer at home can run your own versions of things you pay for or hand your data to: movies and TV, photo backup from your phone, file sync, a password manager, ad blocking for every device in the house, home automation, and game servers. Installing them is the short part. Keeping them updated, backed up, reachable, and secure is the long part, and that is the work BoxPilot does.

| Part | What it covers |
| --- | --- |
| [Apps](#apps) | A catalog of 177 apps and game servers, your own private apps, and one sheet per app with its address, backups, logs, and updates. |
| [Updates](#updates) | One list of everything that can be out of date, on the server and in your GitHub repositories and websites, and a nightly window that installs the small updates by itself. |
| [Backups](#backups) | Backups of every app, of BoxPilot's own database, and of the machine's settings, with restore rehearsals and copies kept off the server. |
| [Monitoring and repair](#monitoring-and-repair) | Drive health, live load, alerts to your phone, and a Repair page that names each problem and offers its fix. |
| [The machine](#the-machine) | Storage and shares, the network, the firewall, virtual machines, services, and accounts. |
| [Websites and accounts](#websites-and-accounts) | The public names this server answers for, traffic to your websites, and a read-only check of your Cloudflare account and GitHub repositories. |
| [Approvals](#how-a-change-runs) | Every change is a recorded job at one of three risk levels. Schedules, [automations](#automations), and optional [AI agents](#agents) go through the same jobs. |

Setup starts from what the server should be. Pick a profile, and BoxPilot checks what is already in place and runs the rest in order, one approved job at a time.

![Setup: nine profiles, from Home server and Ad blocking to Media automation and Essentials only, each with the number of steps left to run](docs/screenshots/setup.jpg)

## What it does

### Apps

- **Catalog.** 177 apps and game servers ([the full list](#the-catalog)). BoxPilot holds a description of each app, not the app: the image comes from the app's own publisher, pinned to an exact build.
- **Install.** A form asks for the ports (checked against the ports in use), the folders (picked from your mounted drives), and the app's own settings, and generates its passwords.
- **One sheet per app.** Its state and version, where to reach it, its backups, its logs, and its Compose file. Apps that have them add a Sign-in tab (address, username, and password), a VPN tab, or a Models tab (Ollama).
- **Reach.** One switch keeps an app on your home network or moves it to Tailscale only, where it gets an HTTPS address with a real certificate. An app can also be published on your own domain through a Cloudflare tunnel.
- **Updates.** New versions are offered between BoxPilot releases. An update backs the app up first, watches the new version for a day, and puts the old one back if it is not healthy. An app can be held at its version.
- **Private apps.** Your own apps whose code and images are private. Their descriptions stay on your server, and they install, update, and back up like catalog apps.
- **Other Compose stacks.** Stacks you started outside BoxPilot are listed with start, stop, restart, and logs. BoxPilot does not change them.
- **Uninstall keeps the data.** Deleting an app's data is a separate job that asks for your password and a typed confirmation.

![Apps: the installed apps with their state, and tabs for the catalog, private apps, and other stacks](docs/screenshots/catalog.jpg)

<!-- every-look:catalog -->
<details><summary>Apps in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-catalog.jpg" alt="Apps in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-catalog.jpg" alt="Apps in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-catalog.jpg" alt="Apps in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-catalog.jpg" alt="Apps in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-catalog.jpg" alt="Apps in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-catalog.jpg" alt="Apps in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-catalog.jpg" alt="Apps in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-catalog.jpg" alt="Apps in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-catalog.jpg" alt="Apps in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-catalog.jpg" alt="Apps in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-catalog.jpg" alt="Apps in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-catalog.jpg" alt="Apps in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-catalog.jpg" alt="Apps in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-catalog.jpg" alt="Apps in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

### Updates

- **Everything in one list.** BoxPilot itself, Ubuntu packages, Docker Engine, Node.js, PHP, Python, command-line tools (npm packages, Composer, pipx tools), and every app: what runs now, the newest version, and what happens next.
- **Repositories and websites.** For the owner, the same list shows the Dependabot updates and security alerts waiting in your GitHub repositories, and whether each website on Cloudflare runs its newest commit. BoxPilot only reads these.
- **The update window.** Off until you turn it on, and 04:30 to 06:30 unless you change it. It installs the small updates by itself: Ubuntu's security updates, patch releases of apps and tools, and the newest Node.js of each installed line. An app is backed up first, and an npm or PyPI release waits three days. Larger updates wait for you, each with its reason.
- **When nothing installs.** The window does nothing while the system disk is nearly full, a drive is missing or read-only, or the server is on its battery. Two failures end the night.
- **What goes back by itself.** An app, a tool, Node.js, or BoxPilot that does not come up healthy is put back to the version before. Ubuntu packages are not: where the system drive uses LVM, the page takes a snapshot first on request.
- **Packages.** Install Ubuntu's updates all at once or picked by hand, see which ones need a restart, and add or remove packages and common tools.

![Updates: 12 of 35 things behind, tabs for Everything, Schedule, Packages, Runtimes, Common tools, and Install, and each row's newest version and what happens next](docs/screenshots/updates.jpg)

<!-- every-look:updates -->
<details><summary>Updates in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-updates.jpg" alt="Updates in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-updates.jpg" alt="Updates in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-updates.jpg" alt="Updates in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-updates.jpg" alt="Updates in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-updates.jpg" alt="Updates in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-updates.jpg" alt="Updates in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-updates.jpg" alt="Updates in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-updates.jpg" alt="Updates in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-updates.jpg" alt="Updates in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-updates.jpg" alt="Updates in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-updates.jpg" alt="Updates in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-updates.jpg" alt="Updates in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-updates.jpg" alt="Updates in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-updates.jpg" alt="Updates in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

### Backups

- **Apps.** Each app's own data is backed up by hand or every night, with the newest five kept. Restore all of it, or one file or folder. Home names an app that has never been backed up, or whose newest backup is more than 14 days old.
- **Rehearsals.** A rehearsal checks a backup against its checksum and unpacks all of it into scratch space while the app keeps running. Run one by hand or every week.
- **BoxPilot's database** is backed up with no downtime, and each backup is restored and checked before it is recorded.
- **Machine snapshot.** One archive to rebuild the server from: the database, every app's settings and secrets, network and firewall settings, and each VM's definition. App data stays in the app backups, so an app without one comes back installed and empty.
- **Copies off the server.** Backups are copied to a backup drive, another computer over SSH, or cloud storage (Backblaze B2, S3, WebDAV, Google Drive, OneDrive, Dropbox). The cloud copy is encrypted under your passphrase before it leaves the server, and the newest copy there is opened again to check it.
- **What an app backup leaves out.** Folders you pointed an app at yourself, such as a photo or media library, are not in its backup.

![Backups: which apps have a backup and how old it is, with tabs for this server, copies off it, the policy, and restore](docs/screenshots/backups.jpg)

<!-- every-look:backups -->
<details><summary>Backups in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-backups.jpg" alt="Backups in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-backups.jpg" alt="Backups in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-backups.jpg" alt="Backups in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-backups.jpg" alt="Backups in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-backups.jpg" alt="Backups in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-backups.jpg" alt="Backups in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-backups.jpg" alt="Backups in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-backups.jpg" alt="Backups in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-backups.jpg" alt="Backups in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-backups.jpg" alt="Backups in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-backups.jpg" alt="Backups in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-backups.jpg" alt="Backups in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-backups.jpg" alt="Backups in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-backups.jpg" alt="Backups in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

### Monitoring and repair

- **Home, Ops, and Today.** Home says whether the server is fine and lists what needs you, worst first, each with the button that fixes it. Ops shows the same facts all at once for a big screen. Today is the morning view, built for a phone.
- **Drives.** Every six hours each drive's own health report (SMART) and file-system errors are read, so a failing drive shows up before it fails.
- **Metrics.** Live CPU, memory, disk, and temperature for the machine, and CPU and memory for each app, with pause, restart, and stop beside the numbers.
- **Repair** finds what is wrong and offers the fix for each problem: a drive that dropped off and came back under a different name, an app still holding the folder that was mounted when it started, a share nobody can write to, an app that cannot write its own data. Each fix is a job at its own risk level.
- **Alerts** go to ntfy, Gotify, a webhook, Discord, or Matrix: failed jobs, full disks, drive warnings, power cuts, and a weekly report. An optional heartbeat to an outside service tells you when the server itself has gone quiet.
- **Logs and Changes.** Any service's or app's log, and a record of what changed on the server and who changed it.

![Ops: the machine's numbers, alerts, the action inbox, and every container and VM](docs/screenshots/ops.jpg)

<!-- every-look:ops -->
<details><summary>Ops in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-ops.jpg" alt="Ops in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-ops.jpg" alt="Ops in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-ops.jpg" alt="Ops in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-ops.jpg" alt="Ops in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-ops.jpg" alt="Ops in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-ops.jpg" alt="Ops in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-ops.jpg" alt="Ops in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-ops.jpg" alt="Ops in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-ops.jpg" alt="Ops in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-ops.jpg" alt="Ops in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-ops.jpg" alt="Ops in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-ops.jpg" alt="Ops in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-ops.jpg" alt="Ops in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-ops.jpg" alt="Ops in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

![Metrics: CPU, memory, swap, load, disks, and temperature, then every app with its CPU and memory](docs/screenshots/performance.jpg)

<!-- every-look:performance -->
<details><summary>Metrics in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-performance.jpg" alt="Metrics in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-performance.jpg" alt="Metrics in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-performance.jpg" alt="Metrics in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-performance.jpg" alt="Metrics in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-performance.jpg" alt="Metrics in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-performance.jpg" alt="Metrics in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-performance.jpg" alt="Metrics in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-performance.jpg" alt="Metrics in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-performance.jpg" alt="Metrics in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-performance.jpg" alt="Metrics in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-performance.jpg" alt="Metrics in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-performance.jpg" alt="Metrics in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-performance.jpg" alt="Metrics in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-performance.jpg" alt="Metrics in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

![Repair: each problem with what is wrong and its fix, then the tools each feature needs](docs/screenshots/repairs.jpg)

<!-- every-look:repairs -->
<details><summary>Repair in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-repairs.jpg" alt="Repair in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-repairs.jpg" alt="Repair in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-repairs.jpg" alt="Repair in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-repairs.jpg" alt="Repair in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-repairs.jpg" alt="Repair in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-repairs.jpg" alt="Repair in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-repairs.jpg" alt="Repair in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-repairs.jpg" alt="Repair in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-repairs.jpg" alt="Repair in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-repairs.jpg" alt="Repair in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-repairs.jpg" alt="Repair in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-repairs.jpg" alt="Repair in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-repairs.jpg" alt="Repair in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-repairs.jpg" alt="Repair in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

### The machine

- **Storage.** Disks and partitions, growing the system volume into free space, snapshots to roll back a bad update, drives and network shares mounted so they come back after a restart, and folders shared with Samba or NFS. A failing drive can be copied onto a new one. Passwords for network shares are never stored in BoxPilot's database.
- **Network.** The router, DNS, the devices on your network (with wake-up), and Tailscale. A VPN profile sends chosen apps through a provider with a kill switch. BoxPilot reads the router and gives you the steps for a change there; it does not sign in to it.
- **Firewall.** Pick a profile, tick the services other devices should reach, apply. Suggestions come from what is listening right now: a database open to the whole network, an app nobody can reach, SSH with no limit on login attempts. Addresses that keep failing to log in are banned. SSH, Tailscale, and BoxPilot itself can never be blocked.
- **Virtual machines** on QEMU/KVM, from ready-made cloud images or your own ISO: start, stop, snapshot, and encrypted backups with restore tests.
- **System.** Name, time zone, language, swap, the battery backup (UPS), schedules, restart and power off, and housekeeping that finds what nothing uses any more and clears only what you tick.
- **Services, and Users & SSH.** The system's services and timers, the server's Linux accounts and admin rights, SSH keys (import from GitHub), and whether passwords may log in over SSH.

![Storage: disks, volumes, mounts, shares, and drive health](docs/screenshots/storage.jpg)

<!-- every-look:storage -->
<details><summary>Storage in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-storage.jpg" alt="Storage in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-storage.jpg" alt="Storage in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-storage.jpg" alt="Storage in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-storage.jpg" alt="Storage in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-storage.jpg" alt="Storage in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-storage.jpg" alt="Storage in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-storage.jpg" alt="Storage in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-storage.jpg" alt="Storage in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-storage.jpg" alt="Storage in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-storage.jpg" alt="Storage in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-storage.jpg" alt="Storage in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-storage.jpg" alt="Storage in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-storage.jpg" alt="Storage in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-storage.jpg" alt="Storage in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

![Network: the gateway, DNS, Tailscale, and a warning when every device depends on this server for DNS](docs/screenshots/network.jpg)

<!-- every-look:network -->
<details><summary>Network in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-network.jpg" alt="Network in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-network.jpg" alt="Network in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-network.jpg" alt="Network in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-network.jpg" alt="Network in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-network.jpg" alt="Network in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-network.jpg" alt="Network in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-network.jpg" alt="Network in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-network.jpg" alt="Network in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-network.jpg" alt="Network in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-network.jpg" alt="Network in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-network.jpg" alt="Network in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-network.jpg" alt="Network in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-network.jpg" alt="Network in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-network.jpg" alt="Network in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

![Firewall: its state, the rules, and suggestions from what is listening](docs/screenshots/firewall.jpg)

<!-- every-look:firewall -->
<details><summary>Firewall in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-firewall.jpg" alt="Firewall in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-firewall.jpg" alt="Firewall in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-firewall.jpg" alt="Firewall in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-firewall.jpg" alt="Firewall in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-firewall.jpg" alt="Firewall in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-firewall.jpg" alt="Firewall in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-firewall.jpg" alt="Firewall in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-firewall.jpg" alt="Firewall in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-firewall.jpg" alt="Firewall in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-firewall.jpg" alt="Firewall in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-firewall.jpg" alt="Firewall in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-firewall.jpg" alt="Firewall in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-firewall.jpg" alt="Firewall in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-firewall.jpg" alt="Firewall in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

![Virtual Machines: two machines with their state, address, and memory, and tabs for backups, media, and the host](docs/screenshots/virtualization.jpg)

![System: the server's name, time, swap, power, and schedules](docs/screenshots/system.jpg)

<!-- every-look:system -->
<details><summary>System in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-system.jpg" alt="System in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-system.jpg" alt="System in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-system.jpg" alt="System in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-system.jpg" alt="System in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-system.jpg" alt="System in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-system.jpg" alt="System in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-system.jpg" alt="System in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-system.jpg" alt="System in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-system.jpg" alt="System in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-system.jpg" alt="System in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-system.jpg" alt="System in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-system.jpg" alt="System in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-system.jpg" alt="System in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-system.jpg" alt="System in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

### Websites and accounts

These pages look past the server, at what you run in public.

- **Hosted domains.** Every public name this server answers for, through a Cloudflare tunnel or a proxy: whether it resolves, answers from the internet and from inside, has a good certificate, and has a backed-up app behind it. A name that goes down, or a certificate near its end, sends an alert.
- **Site traffic.** For each domain on your Cloudflare account, wherever the site runs: visitors, page views, data sent, where people come from, and days busier than usual. It changes nothing at Cloudflare.
- **Audit.** A scheduled check of your Cloudflare account (domains, rules, Workers, tunnels, tokens) and your GitHub repositories (known vulnerabilities, leaked keys, code alerts), with the fix for each finding. It takes read-only tokens, refuses one it can tell is able to write, and fixes nothing itself.

![Hosted domains: three names with their DNS, certificate, answers from the internet and from this server, uptime, and backup](docs/screenshots/hosted.jpg)

![Site traffic: three websites with visitors a day, page views, data sent, and one busier than usual](docs/screenshots/traffic.jpg)

![Audit: 33 findings by severity across Cloudflare and GitHub, each with how to fix it](docs/screenshots/audit.jpg)

### Today, and on your phone

<table>
<tr><td width="70%" valign="top"><img src="docs/screenshots/today.jpg" alt="Today: waiting for approval, needs a look, the agents' digest, what ran, and what is backed up off this server"></td>
<td width="30%" valign="top"><img src="docs/screenshots/phone-today.jpg" alt="Today on a phone, with the bottom tab bar"></td></tr>
</table>

<!-- every-look:today -->
<details><summary>Today in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-today.jpg" alt="Today in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-today.jpg" alt="Today in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-today.jpg" alt="Today in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-today.jpg" alt="Today in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-today.jpg" alt="Today in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-today.jpg" alt="Today in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-today.jpg" alt="Today in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-today.jpg" alt="Today in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-today.jpg" alt="Today in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-today.jpg" alt="Today in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-today.jpg" alt="Today in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-today.jpg" alt="Today in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-today.jpg" alt="Today in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-today.jpg" alt="Today in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

Add BoxPilot to your phone's home screen and it opens like an app. Turn on notifications and a job waiting for approval reaches your phone. Tapping it opens the normal approval: a notification never approves anything by itself. Notifications need BoxPilot's HTTPS address, and Today is kept on the device for a day so it can be read offline.

### Automations

Chains of jobs, run in order, each one recorded. Add one from the shelf (Update night, Belt and braces, and seven more) or build your own from the low- and medium-risk jobs. A chain runs by hand, on a schedule, after another chain, from a webhook, or when a health condition turns bad. A step can retry when something fails for a moment, or keep going on failure. A dry run shows what a chain would do. High-risk jobs cannot be in a chain. A run cut off by a restart says so, instead of claiming it is still running.

![Automations: the saved chains with their schedules and last runs, and the shelf](docs/screenshots/automations.jpg)

<!-- every-look:automations -->
<details><summary>Automations in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-automations.jpg" alt="Automations in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-automations.jpg" alt="Automations in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-automations.jpg" alt="Automations in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-automations.jpg" alt="Automations in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-automations.jpg" alt="Automations in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-automations.jpg" alt="Automations in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-automations.jpg" alt="Automations in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-automations.jpg" alt="Automations in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-automations.jpg" alt="Automations in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-automations.jpg" alt="Automations in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-automations.jpg" alt="Automations in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-automations.jpg" alt="Automations in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-automations.jpg" alt="Automations in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-automations.jpg" alt="Automations in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

### Agents

An agent is a small language model on this server with one job: keep an eye on the server, plan updates, audit the backups, check that ad blocking is working, answer questions, or show new people around. Each starts from a template you can change. Agents are off until you turn them on.

- **Agents read.** When one thinks something should change, it writes a card, and the change runs as a normal job after you approve it. The owner can give an agent leave for chosen operations: a low-risk one may run at once, and a low- or medium-risk one may be staged for your approval. High risk is always a card.
- **Limits.** Agents run at the lowest priority in their own capped service: four processors in the background and eight while you wait for an answer unless you change them, and 12 GB of memory. An agent with leave runs at most 3 operations a run and 20 a day.
- **Model.** The one on this server, unless the owner connects Claude (Agents → Connect Claude). Then you choose, agent by agent, whether Claude may be used and what may leave this server, under a monthly cap you set.
- **Control.** Pause them all, pause until tomorrow, or stop everything at once. A nightly check scores their answers against questions you set. With the Zulip app installed, you can message an agent in a chat room.

![Agents: the latest digest, the agents with their schedules and budgets, and cards waiting for approval](docs/screenshots/agents.jpg)

<!-- every-look:agents -->
<details><summary>Agents in every look</summary>

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/blend-agents.jpg" alt="Agents in Home + Ops"><br>Home + Ops</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/launcher-agents.jpg" alt="Agents in Launcher"><br>Launcher</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/console-agents.jpg" alt="Agents in Command Center"><br>Command Center</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/aqua-agents.jpg" alt="Agents in Aqua"><br>Aqua</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/blueprint-agents.jpg" alt="Agents in Blueprint"><br>Blueprint</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/phosphor-agents.jpg" alt="Agents in Phosphor"><br>Phosphor</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/rack-agents.jpg" alt="Agents in Rack Panel"><br>Rack Panel</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/swiss-agents.jpg" alt="Agents in Swiss Poster"><br>Swiss Poster</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/toybox-agents.jpg" alt="Agents in Toybox"><br>Toybox</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/cockpit-agents.jpg" alt="Agents in Glass Cockpit"><br>Glass Cockpit</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/eink-agents.jpg" alt="Agents in E-Ink"><br>E-Ink</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/quest-agents.jpg" alt="Agents in Quest"><br>Quest</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/every-look/transit-agents.jpg" alt="Agents in Transit Map"><br>Transit Map</td><td width="33%" valign="top"><img src="docs/screenshots/every-look/raygui-agents.jpg" alt="Agents in Raygui"><br>Raygui</td></tr>
</table>
</details>
<!-- /every-look -->

## How a change runs

Every change BoxPilot can make is declared in the code as an operation: about 200 of them, each with a risk level, the settings it takes, and what it runs. The page is not a shell. Nothing runs that is not declared.

| Risk | What it asks | Examples |
| --- | --- | --- |
| Low | One click | Restart an app, resume a paused app |
| Medium | A preview of what will run, then Confirm | Install, update, or uninstall an app; install Ubuntu's updates; add a firewall rule |
| High | Your password, and for some a typed confirmation | Delete an app's data, restore from a backup, erase a disk, restart the server, update BoxPilot |

```mermaid
flowchart LR
  you["You, in a browser or on a phone"] --> web
  auto["Schedules, automations, the update window, agents"] --> web
  web["Web app, no admin rights"] --> job{"A job at its risk level"}
  job -- approved --> helper["Helper, root with no network"]
  helper --> op["The declared operation and nothing else"]
  op --> server[("Your server")]
```

- **Jobs.** A change is a job with its steps, its live output, and who approved it. It runs on the server, so closing the browser does not stop it. Changes lists every one.
- **The password window.** A password given at an approval covers further high-risk approvals from that browser for ten minutes. Settings → Approvals can make every approval ask for the password instead.
- **The level follows what a job touches.** A medium job whose settings reach something a high one guards, such as a home folder or the backup destination, is raised to high.
- **People.** The owner does everything. An operator starts and approves their own low- and medium-risk jobs. A viewer looks.
- **Two services.** The web app runs as its own user with no admin rights. A separate helper runs as root with no network access, takes requests only over a local socket, and accepts only declared operations with checked settings.
- **Unattended work.** Schedules, automations, the update window, and agents with leave run in the name of the person who set them up, and never at high risk.
- **Checked, not assumed.** Database and VM backups are restore-tested, and a firewall profile, a restore, a disk format, or an update refuses to run if what you reviewed has changed since.

## Install

BoxPilot needs Ubuntu Server 22.04, 24.04, or 26.04 LTS, the three releases CI tests on (most host tests run on 24.04 and 26.04 only). It runs on 64-bit Intel, AMD, and ARM processors, and needs 1 GB of memory to install (2 GB or more once apps run) and 2 GB of free space before any apps.

```bash
curl -fsSL https://raw.githubusercontent.com/AES256Afro/BoxPilot/main/scripts/boxpilot-install.sh | sudo sh -s -- --ref v1.271.2
```

The installer checks the machine first (release, processor, memory, free space, the port) and stops before changing anything if one of them will not do. Add `--check` to run only that, without `sudo`. It then sets up Node 24, builds BoxPilot in `/opt/boxpilot`, starts its services, and prints the address to open with a one-time setup code.

- **How you reach it.** If Tailscale is already running on the server, BoxPilot listens on the server only and is published at an HTTPS address on your tailnet. If it is not, BoxPilot listens on your home network over plain HTTP, on port 8787. `--access tailscale`, `--access lan`, or `--access local` chooses, and `--port` changes the port. BoxPilot opens nothing to the internet: an app becomes public only when you publish it through a Cloudflare tunnel.
- **First steps.** Create your account, say what the server is for (home server, ad blocking, virtual machines, development, media server, media automation, smart home, monitoring, or just the essentials), and follow the checklist on Ops.
- **Sign-in.** A password, a passkey, your Tailscale account, or GitHub, with an authenticator app as an optional second step.
- **New releases.** BoxPilot says when one is out. Installing it asks for your password and the release tag typed out. It copies the database first, and puts the old version back by itself if the new one does not come up healthy.
- **Locked out?** Run `sudo /usr/local/bin/node /opt/boxpilot/scripts/boxpilot-owner.mjs reset-password <user name>` on the server.

## Pages

The pages, grouped as the menu groups them.

**Overview**

| Page | What it does |
| --- | --- |
| **Home** | Is everything OK, what needs you, and your apps with their health, in one screen. |
| **Ops** | The same facts all at once for a big screen: each drive's health, the battery backup (UPS), key services, the job queue, which apps are backed up where, and the setup checklist. |
| **Today** | The morning view: what is waiting for your approval, what needs a look, what ran overnight, and the agents' digest. Built for a phone first. |

**Manage**

| Page | What it does |
| --- | --- |
| **Apps** | What is installed, the catalog, your private apps, and other Compose stacks: install, set up, update, back up, restore, remove. |
| **Storage** | Disks and partitions, grow the system drive into free space, snapshots to roll back a bad update, mount drives and network shares so they come back after a restart, share folders with other computers. |
| **Network** | Your router, DNS, the devices on your network (with wake-up), Tailscale, and a VPN to send chosen apps through. Checks whether your whole network loses the internet when this server is off, and gives the router steps to fix that. |
| **Hosted domains** | Every public name this server answers for: does it resolve, does it answer from the internet and from inside, is the certificate good, is the tunnel up, is the app behind it backed up. Checked on a schedule you set. |
| **Firewall** | Choose who can reach what. Suggestions come from what is listening. Ban addresses that keep failing to log in. |
| **Backups** | Backups of every app and of BoxPilot's database, machine snapshots to rebuild the server from, copies kept off the server, and restore. |
| **Virtual Machines** | Virtual machines from ready-made cloud images or your own ISO: start, stop, snapshot, encrypted backups with restore tests. |

**Keep it running**

| Page | What it does |
| --- | --- |
| **Updates** | Everything that is behind in one list, the nightly update window, Ubuntu's packages, Node.js, PHP, Python and their tools, and installing or removing packages. |
| **Repair** | Finds what is wrong and offers the fix for each problem. Lists what is installed and what you would need to rebuild this server from nothing. |
| **Logs** | Any service's or app's log: search, filter, follow live, download. |
| **Changes** | What changed on this server and who changed it, newest first: every job as it ended, and the schedules, settings, and people changed. |
| **Services** | The system's services and timers: start, stop, restart, turn on at boot, read their logs. |
| **System** | Name, time zone, language, memory and swap, drive trim, the battery backup (UPS), power, schedules, and BoxPilot's own updates. Housekeeping finds what nothing uses any more and clears only what you tick. |
| **Metrics** | Live CPU, memory, disk, and temperature for the machine, and CPU and memory for each app, with pause, restart, and stop. |

**More**

| Page | What it does |
| --- | --- |
| **Automations** | Chain jobs you already trust and run them on a schedule, after another chain, from a webhook, or when a health condition turns bad. |
| **Agents** | Helpers that run on this server and answer questions about it, write a morning digest, and suggest fixes. Off until you turn it on. |
| **Users & SSH** | The server's Linux accounts, admin rights, SSH keys (import from GitHub), whether passwords may log in over SSH. |
| **GitHub** | Where this copy of BoxPilot came from: each release and the checksums of its files. Read-only. |
| **Audit** | A scheduled, read-only check of your Cloudflare account and GitHub repositories, with the fix for each finding. |
| **Site traffic** | How much each of your websites is used, as Cloudflare saw it. |
| **Settings** | Approval mode, alerts, sign-in, the people who may sign in and their roles, and Appearance: fourteen looks, light or dark, accent color, wallpaper, and row size, kept per browser so a phone and a wall screen can differ. |
| **Setup** | Profiles for what the server should be, each a list of steps run as normal jobs, and files to install Ubuntu and BoxPilot on another machine. Opened from Home. |

## The catalog

177 apps and game servers, each installed and managed the same way. Each app is one description file, and BoxPilot writes its Docker Compose file from it, so installing, updating, reconfiguring, backing up, and restoring work the same way for every app.

<!-- apps:start -->
| Category | Apps |
| --- | --- |
| Developer tools (22) | Baserow, code-server, CyberChef, Directus, Docker Registry, Dockge, draw.io, Forgejo, InfluxDB, IT-Tools, MariaDB, Metabase, MongoDB, n8n, NocoDB, pgAdmin, phpMyAdmin, Portainer CE, PostgreSQL, Semaphore, Valkey (Redis), Verdaccio |
| Monitoring (20) | BaselineWatch, Beszel, Beszel agent, cAdvisor, changedetection.io, Diun, Dozzle, Glance, Grafana, Grafana Alloy, Healthchecks, Homepage, LibreSpeed, Loki, Netdata, node-exporter, Prometheus, Scrutiny, Speedtest Tracker, Uptime Kuma |
| Games (17) | 7 Days to Die server, Core Keeper server, Crafty Controller, EmulatorJS, Enshrouded server, Factorio server, FarSpace, Minecraft server, Necesse server, Palworld server, Project Zomboid server, PufferPanel, RomM, Satisfactory server, Terraria server, V Rising server, Valheim server |
| Knowledge (14) | AuDHDMAP, BookStack, Docmost, HedgeDoc, Joplin Server, Karakeep, Keel, linkding, Linkwarden, Memos, Shiori, Trilium Notes, wallabag, Wiki.js |
| Media automation (14) | autobrr, Bazarr, Deluge, FlareSolverr, Lidarr, NZBGet, Prowlarr, qBittorrent (through a VPN), Radarr, SABnzbd, slskd, Sonarr, Tdarr, Transmission |
| Media (13) | Audiobookshelf, Emby, Jellyfin, Jellyseerr, Maintainerr, MeTube, Navidrome, Overseerr, Pinchflat, Plex Media Server, Stremio (through a VPN), Tautulli, Wizarr |
| AI (9) | AnythingLLM, LibreTranslate, LLMCoach, Ollama, Open WebUI + Ollama, OpenPlaud, Plaud2Claude, Strata, Whisper (speech to text) |
| Communication (9) | Apprise API, Element web, Gotify, Mailpit, Matrix server (Tuwunel), Mattermost, Mumble server, ntfy, Zulip |
| Files (8) | File Browser, Nextcloud, PairDrop, Paperless-ngx, Pingvin Share X, Resilio Sync, Stirling PDF, Syncthing |
| Home automation (8) | ESPHome, Frigate, Home Assistant, Mosquitto (MQTT broker), Node-RED, OctoPrint, Z-Wave JS UI, Zigbee2MQTT |
| Network (8) | Apache Guacamole, Cloudflare DDNS, Cloudflare Tunnel, NetAlertX, Nginx Proxy Manager, SmokePing, UniFi Network Application, WireGuard (wg-easy) |
| Productivity (6) | Baïkal, FreshRSS, Miniflux, Planka, SearXNG, Vikunja |
| Security (6) | 2FAuth, F*ck The Data Brokers, Pocket ID, Porchlight, TheySpy, Vaultwarden |
| Household (5) | Grocy, Homebox, Mealie, Monica, Tandoor Recipes |
| Backup (4) | Backrest, Duplicati, Kopia, MinIO |
| Books (4) | Calibre-Web, Kavita, Komga, Suwayomi |
| Finance (4) | Actual Budget, FinancialAuthority, Firefly III, Wallos |
| Ad blocking and DNS (3) | AdGuard Home, Pi-hole, Technitium DNS Server |
| Photos (2) | Immich, PhotoPrism |
| Administration (1) | Protec |
<!-- apps:end -->

## What runs in the background

- **Drive health**: every six hours, each drive's own health report (SMART) and file-system errors are read.
- **Update checks**: every hour, BoxPilot reads Ubuntu's package lists, the newest Node.js, PHP, and Python releases, its own releases, and new versions of your apps.
- **The update window** (off until you turn it on): the small updates, at night.
- **Backups and restore rehearsals** on the schedules you set, each recorded as a job.
- **Alerts** through ntfy, Gotify, a webhook, Discord, or Matrix: failed jobs, full disks, drive warnings, power cuts. A weekly report sums up the week.
- **Hosted domains**: every few minutes (you choose how many), each public name this server serves is looked up, asked for a page from the internet's side and from inside, and its certificate read. A name down twice running, or a certificate inside its last two weeks, is one alert.
- **Site traffic and Audit** (once you connect Cloudflare or save a token): read on the schedules you set, every 6 and every 24 hours to start with.
- **Heartbeat** (off until you turn it on): every five minutes, unless you choose another interval, the server checks in with a service you choose, such as healthchecks.io. When the check-ins stop, because the power is out or the server crashed, that service alerts your phone. An alert sent from the server itself cannot do this.
- **After a power cut**: a few minutes after the server comes back from losing power, it checks that devices on your network can look up names again, and that the server itself can.
- **Agents** (off until you turn them on): the digest and checks you schedule, at idle priority.

## What it installs on your server

| Service | What it does | When it runs |
| --- | --- | --- |
| `boxpilot.service` | The web app. Runs as its own user, `boxpilot`, with no admin rights. | Always |
| `boxpilot-helper.service` | Takes each approved job from the web app, checks it against the declared operations, and runs it or starts its task. Runs as root with no network access, reachable only through a local socket. | Always |
| `boxpilot-run@.service` | One declared root task for one approved job, such as installing packages, changing the firewall, or mounting a drive. | Only while a job needs it |
| `boxpilot-storage-scan.timer` | Reads drive health and file-system errors. Changes nothing. | Every six hours |
| `boxpilot-apt-refresh.service`, `boxpilot-libvirt-foundation.service`, and the `*-install` services | Fixed root tasks: refreshing the package list, preparing the VM network and storage, and installing Docker, restic, the drive-check tools, or the VM tools. | Only when a job needs one |
| `boxpilot-agents.service` | Runs the agents, capped as described above. | Only once you turn Agents on |
| `boxpilot-model-gateway.service` | Holds the Claude key. | Only once you connect Claude |
| `boxpilot-heartbeat.timer` | Sends one bare request to your check-in address, with nothing about the server in it. | Only once you turn it on |

Apps run in Docker. Beyond Node 24, BoxPilot, and four small tools the installer adds when they are missing (curl, ca-certificates, tar, xz-utils), nothing is installed until a job you approved installs it, Docker included.

## Looks

Settings → Appearance changes every page at once. Pick a look and it applies straight away, with Keep this look or Go back. Each look below is its Home on a made-up server; every other page follows it. To try one, pick it from the Look menu in the demo's bar, or open the demo in it directly, as in [boxpilot.getnerp.com/?look=phosphor](https://boxpilot.getnerp.com/?look=phosphor).

<table>
<tr><td width="33%" valign="top"><img src="docs/screenshots/looks/blend.jpg" alt="Home + Ops: Glass over a wallpaper, with the console's numbers inside. The default."><br><b>Home + Ops</b><br>Glass over a wallpaper, with the console's numbers inside. The default.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/launcher.jpg" alt="Launcher: Home's wallpaper, frosted glass and dock on every page."><br><b>Launcher</b><br>Home's wallpaper, frosted glass and dock on every page.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/console.jpg" alt="Command Center: The Ops console on every page, Home included."><br><b>Command Center</b><br>The Ops console on every page, Home included.</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/looks/aqua.jpg" alt="Aqua: Mac OS X, 2001: pinstripes, gel buttons, a source list and a dock."><br><b>Aqua</b><br>Mac OS X, 2001: pinstripes, gel buttons, a source list and a dock.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/blueprint.jpg" alt="Blueprint: The server as a technical drawing on blue drafting paper."><br><b>Blueprint</b><br>The server as a technical drawing on blue drafting paper.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/phosphor.jpg" alt="Phosphor: A green CRT terminal with a key for every action."><br><b>Phosphor</b><br>A green CRT terminal with a key for every action.</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/looks/rack.jpg" alt="Rack Panel: Brushed-metal rack units, LEDs and segment displays."><br><b>Rack Panel</b><br>Brushed-metal rack units, LEDs and segment displays.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/swiss.jpg" alt="Swiss Poster: White, black and one red: type and rules, no boxes."><br><b>Swiss Poster</b><br>White, black and one red: type and rules, no boxes.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/toybox.jpg" alt="Toybox: Chunky pastel cards and buttons that press down."><br><b>Toybox</b><br>Chunky pastel cards and buttons that press down.</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/looks/cockpit.jpg" alt="Glass Cockpit: Round gauges, a master caution lamp and soft keys."><br><b>Glass Cockpit</b><br>Round gauges, a master caution lamp and soft keys.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/eink.jpg" alt="E-Ink: Black on e-paper grey: serif text, dithered bars, shapes and words for status."><br><b>E-Ink</b><br>Black on e-paper grey: serif text, dithered bars, shapes and words for status.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/quest.jpg" alt="Quest: An RPG party screen: apps are party members, problems are quests."><br><b>Quest</b><br>An RPG party screen: apps are party members, problems are quests.</td></tr>
<tr><td width="33%" valign="top"><img src="docs/screenshots/looks/transit.jpg" alt="Transit Map: The box as a subway map, with a line status board."><br><b>Transit Map</b><br>The box as a subway map, with a line status board.</td><td width="33%" valign="top"><img src="docs/screenshots/looks/raygui.jpg" alt="Raygui: The style of the raygui toolkit: a pixel font, pixel icons and square grey controls."><br><b>Raygui</b><br>The style of the raygui toolkit: a pixel font, pixel icons and square grey controls.</td></tr>
</table>

## Development

Requires Node.js 24 and npm 11.

```bash
npm install
npm run dev               # UI at http://127.0.0.1:5173
npm run check             # build + tests + syntax checks
npm run demo              # the built UI on made-up data at http://127.0.0.1:8799
npm run demo:screenshots  # photograph the demo's pages (needs Chrome; the script's header says how the README's own pictures are taken)
npm run demo:every-look   # retake each page in every look and the README's galleries
node scripts/look-check.mjs look aqua  # score a look against its drawing (needs Chrome)
```

`npm run build && npm start` listens on `127.0.0.1:8787` (`BOXPILOT_HOST` changes it). Installs on a server run as the systemd services in `deploy/`.

In the code: every action is declared in `server/ops/` with its risk level, the settings it takes, and what it runs ([ADR-001](docs/DECISIONS.md)). An app is a description file in `catalog/`. The web process talks to the helper over a local socket.

## Private access over Tailscale

The installer publishes BoxPilot on your tailnet itself when Tailscale is already running on the server. BoxPilot does not install Tailscale or join a tailnet for you: the Network page prints the two commands for that. To publish BoxPilot on the tailnet afterwards, by hand:

```bash
sudo tailscale serve --bg http://127.0.0.1:8787
```

Open the HTTPS address from any device on your tailnet. Keep Funnel off. BoxPilot still asks everyone to sign in.

## Documentation

- [Roadmap](docs/ROADMAP-V2.md) · [Decisions](docs/DECISIONS.md) · [Architecture](docs/ARCHITECTURE.md) · [Release notes](docs/RELEASE-NOTES.md)
- [Virtual machines](docs/VIRTUALIZATION.md) · [Backups](docs/BACKUPS.md) · [Recovery kit](docs/RECOVERY.md) · [Network](docs/NETWORK.md)
- [Ubuntu Server installation runbook](UBUNTU-SERVER-INSTALL-RUNBOOK.md) · [A forgotten password](docs/AUTHENTICATION-RECOVERY.md#a-forgotten-password)
- [Legacy documentation](docs/legacy/README.md), kept for history

## Contributing

Read [`CLAUDE.md`](CLAUDE.md) first. New actions are declared operations, new apps are description files, and `npm run check` must pass.

## License

AGPL-3.0-only, see [`LICENSE`](LICENSE). [`NOTICE`](NOTICE) adds terms under section 7: a copy or fork, including one run as a network service, keeps the attribution line "Based on BoxPilot by AES256Afro", says it has been changed, and does not use the BoxPilot name. Apps that BoxPilot installs are separate programs under their own licenses.
