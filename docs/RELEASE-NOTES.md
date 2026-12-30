# Release notes

One section per release, newest first. Changes merged since the last release go under Unreleased; `npm version` turns that section into the new version's (`scripts/sync-version.mjs`). The agents read this file by version: a section newer than the installed copy is left out of what they search (`server/assistant/knowledge.mjs`).

## Unreleased

## 1.277.0 (2026-12-30)

- Storage can open a drive or a network share: see its folders and files, what takes the most room, and delete what you no longer need. Deleted items go to a trash on the same drive, where you can put them back. The drive has the room again after you empty the trash.

## 1.276.0 (2026-12-30)

- Backups shows how much room each app's backups take, on this server and on the backup drive, and how soon the drive is full.
- You can limit how many backups of each app are kept, for all apps or for one, on this server and on the backup drive. The page shows which ones a limit deletes before you save it. Until you set a limit for the backup drive, nothing is deleted from it.
- Delete oldest removes as many of an app's oldest backups as you choose. The newest three always stay.
- You can set a size above which an app's backups are marked. It only warns. Repair also warns when the backup drive will be full within 30 days.

## 1.275.0 (2026-12-30)

- An app is offered an update when only its database, cache or another helper container has a newer image, such as a security fix for Redis. Before, that update waited until the app itself had a new version. The app's page and Updates name what moves, and Skip, Hold and Go back work for it too.
- Updates can deploy a website whose newest commit is not live, from its row or with Update everything. It needs a Cloudflare token that may deploy, which Updates helps you make; without it the row says how to do it at Cloudflare.
- A website that was deployed from a computer can be compared with its repository. BoxPilot finds the repository by the Worker's name in its Cloudflare config, suggests one where it only finds the name, and lets you choose the repository and folder. Before, the row said that it could not be checked.
- Updates can have Cloudflare build such a website from its repository from then on. You choose which ones, with your password.
- Updates can turn on GitHub's security updates in the repositories you choose. It takes a GitHub token that is used once and not saved. The page also says how to turn them on in every repository on GitHub, without a token.
- Security alerts are listed by package, with the version that fixes them: 25 alerts about one package are one line.
- A failed check shows what it printed, and says when the same check fails on the default branch too. Then the update is not the cause, and you can merge it anyway.
- Updates says when a website does not answer, and which of your domains have no website.

## 1.274.0 (2026-12-30)

- Updates has a button that updates everything. Update everything lists all that waits on this server and in your repositories, with what each update does, and installs what you leave ticked, one after another. You can leave the page: it shows how far it is, you can stop it, and you get one message at the end. New major versions are listed but not ticked. BoxPilot's own update still asks for your password.
- Check everything replaces Check again on Updates. It reads Ubuntu's lists, the releases, your repositories and your websites again.
- Each row on Updates has its own Update button. Until now a row only led to the page that updates it.
- BoxPilot can merge the updates in your GitHub repositories once their checks pass, run failed checks again, skip a version, and add the file that makes Dependabot look for new versions. It needs a second GitHub token for that, which Updates helps you make; without it nothing changes. That token can change the code in the repositories you give it.
- A repository's security alerts say what each one needs: an update that already waits, a GitHub setting (with the link), or a fix that does not exist yet.
- The update window can merge patch releases in your repositories at night, once you tick that under Schedule.
- Changing an app's settings, its password or who can reach it no longer updates the app. The change also moved the app and its helper containers to the catalog's version, even when the app was held at its version or had just been taken back a version, and BoxPilot went on showing the old version. The app now stays on the version it runs until you update it. An app that was moved this way shows the version it really runs after its next settings change or update.
- Storage, Drives can test a drive for bad sectors, and says whether its errors are old or current. Test reads every place that failed before, from the drive's own logs and this server's, and 2,000 more spread over the disk. It names the files on sectors that do not read, and it tells a bad USB connection apart from a bad disk. The drive is unmounted for it, usually for a minute or two, and the apps using it are paused. Nothing on the drive is written, and the test stops early on a drive that is clearly failing.
- Repair sees a USB drive that dropped before the last restart. It read the kernel log of the present boot only, so a restart hid the drops before it.
- A SATA disk's unreadable sectors are counted once. Two of the drive's counters list the same sectors, and BoxPilot added them up, so 13 showed as 26 or more. Reads the drive reported as failed are now shown apart from the sectors.
- The alert for a disk whose errors are climbing says since when, and on which day the count last rose.
- An agent's card is titled by what its steps do, for example "Copy backups to the backup drive", and each step shows BoxPilot's own description of the operation. The agent's title and reason stand below, marked as not checked by BoxPilot. Until now the agent wrote the title, and a card could promise a backup that its step does not make.
- Approving an agent's step shows what the operation does, also when it takes no settings.
- An agent no longer sends you a notice about a problem you were told of in the last seven days, by any agent or by BoxPilot's own alert, unless its figures have changed (a count by half, a percentage by ten points). It sends none that says everything is fine. A notice that does not match what the agent read goes back to the agent once to be corrected.
- An agent's card closes by itself one hour after the alert it was about has cleared, or when one of its steps can no longer be carried out, for example because you removed or stopped the app. The run it came from says why it closed. A card the agent proposes again stays open for 21 days at most, and is then not proposed again for 14.
- Agents see the copies on your backup drive, and that a network share is another machine. Until now they reported that no copy leaves this server while the nightly copy ran.
- Agents no longer call an app you stopped unhealthy, and do not propose to start it unless someone asks. They also find an app's other containers, such as its database or VPN, when they look up where something runs.
- An agent's answer is checked more closely: a figure without a source must match what that run read, a statement about several apps must be true of each one, and healthy and unhealthy are compared with the tool's result.
- The notice about waiting agent cards opens the Agents page. It opened Repairs.

## 1.273.0 (2026-12-27)

- BoxPilot warns you before this server's Tailscale key expires, 14 days ahead and again at 3 days, and tells you when Tailscale needs the server to sign in again. Until now the server dropped off your tailnet on that day with no notice. The Tailnet tab on the Network page shows the date, and once the key has expired it shows the sign-in link to an operator or the owner. To stop the key from expiring, choose Disable key expiry for this server in the Tailscale admin console.
- The heartbeat now also goes quiet when BoxPilot itself has been down for two checks in a row, so your dead man's switch alerts you when BoxPilot has crashed, not only when the server is off. Backups, the update window and every alert run inside BoxPilot, so until now a crashed BoxPilot told nobody. One restart or upgrade does not set it off. Settings, Notifications, Heartbeat has a box to turn this off, and shows when a ping was withheld and why.
- The audit trail keeps password resets, role changes, approvals and settings changes for up to 400 days (the newest 50,000 of them). Sign-ins keep their own newest 5,000, and notices, timers and what agent runs log about themselves keep another 5,000, so neither can push the other entries out. Until now one count of 20,000 covered everything, which agent runs could fill in about two weeks.
- Jellyfin, Plex, Immich and Frigate get this server's GPU render node (Intel or AMD) when it has one, so video can be transcoded or decoded on the GPU. Each app's notes say where to switch it on, and an installed app picks it up at its next update or settings change. Emby and PhotoPrism still use the processor.
- A health alert, an all-clear, a failed job and the weekly report now carry a link to the page in BoxPilot that answers them: tapping one in ntfy or Gotify opens it, and Discord, Matrix and a webhook get it in the message. The link is BoxPilot's HTTPS address, saved when you turn on pushes for a device or save Settings, Approvals, so that address now goes to your notification target with every alert, not only with approval requests.
- Updating a pipx tool that belongs to the whole server or to root no longer builds anything from source as root: pip takes prebuilt packages only, and when a release has none, or PyPI cannot be read, the tool stays on the version it had and the job says so.
- The recovery kit and `docs/RECOVERY.md` say what a rebuild does not bring back (Linux accounts and SSH keys, shares and share passwords, NFS exports, the certificate authority for HTTPS on your network, saved credentials, the release key, the server's place on the tailnet) and what to do about each. The rebuild has a new step 6 for it, nine in all. Download a new kit.
- `docs/ARCHITECTURE.md` says plainly that the web service's account can ask the root helper for any registered operation, and that roles, risk tiers and approvals are checked in the web service only.

## 1.272.0 (2026-12-26)

- A fourteenth look, Raygui: the style of the raygui toolkit, with a pixel font, pixel icons, square grey controls and a status bar along the bottom. Pick it in Settings → Appearance. It is dark only.
- The public demo opens in the Home + Ops look, light, on a first visit, as a new install does. It was Command Center. Nothing changes on a server.

## 1.271.2 (2026-12-24)

- The public demo: a Look menu in the bar at the bottom switches between all thirteen looks, and an address ending in `?look=aqua` (or any other look) opens the demo in that look. Nothing changes on a server.
- Command Center and the other looks with a rail down the side (Blueprint, Phosphor, Rack Panel, Quest, Transit Map): Settings no longer falls off the bottom of a window shorter than the rail, where nothing could scroll to it. The icons draw closer, and in a very short window the less-used areas go behind All areas.
- The public demo: Today no longer says the apps' figures could not be read. The README is rewritten around what BoxPilot does, with pictures of the current pages. Nothing changes on a server.

## 1.271.1 (2026-12-24)

- Patch releases of apps from other publishers, and of the databases beside them, are looked for once a day and offered sooner. Until now each was moved by hand. Bigger versions still are.
- Suwayomi and Mumble install the publisher's stable version: Suwayomi 2.4.2373, which has a Java security fix, and Mumble 1.5.939. Both were on pre-release builds. A Mumble server that already runs 1.6 stays on it, because 1.5 cannot read its data.
- An installed app is never taken back to an older version. When BoxPilot's version of an app is older than the one you run, an update, a settings change or a new install over its data keeps yours, and Updates says so.

## 1.271.0 (2026-12-24)

- The public demo: an approval shows the operation's real risk, with the password and typed confirmation a server asks for. Every one said medium, so "Delete data" looked like a single click. Nothing changes on a server.
- Updates has a Runtimes tab: the Node.js, PHP and Python on this server, each beside the newest release of its line, with how long that line is supported. The newest releases are read every hour, and what could not be read says so instead of looking up to date.
- BoxPilot's own Node.js can be updated there. Until now it stayed at the release of the first install. The new one is checked and put beside the old one with your global npm packages, BoxPilot restarts on it once nothing else is running, and it goes back to the old one by itself if it is not well. You are told when that happened.
- Updates opens on Everything: one row for each thing on this server that can be out of date (Ubuntu, Docker, Node.js, PHP, Python, BoxPilot and every app), with the version it runs, the newest one, and what happens next. "Up to date" is only said when both were read within the day; what could not be read has its own mark and the reason. The number on Updates in the menu now counts these rows.
- Ubuntu's package lists are read every hour. Ubuntu's own timer does it once or twice a day, so a security fix could be out for hours before Updates said so.
- Updates, Runtimes lists the command-line tools too: the global npm packages of each Node.js, Composer, and pipx tools, each beside its newest release and updated from there. A new major version is a choice of its own. If a tool's command stops answering after an update, the old release is put back. Composer and pipx can be added from the same place, and PHP is offered with the modules Composer needs.
- Another Node.js line can be installed beside BoxPilot's, as node26, npm26 and npx26, updated and removed again.
- Updates, Everything lists your GitHub repositories and your websites on Cloudflare too, for the owner. A repository shows the updates and security alerts that wait in it and whether anything looks for new versions; a website shows whether its newest commit is live and what waits in the repository it is built from. Read every six hours with the Audit's read-only tokens.
- The Audit's GitHub token needs three more permissions for that, all Read: Contents, Pull requests and Actions, and the Cloudflare token needs Cloudflare Pages · Read if a site is on Pages. Updates names what is missing, with the page to add it on; the token stays the same.
- A repository where nothing looks for new versions gets a ready `dependabot.yml` for its packages, opened on GitHub already filled in, or one script that opens a pull request in each. Where a check has to pass before merging, a workflow that lets GitHub merge patch releases by itself is offered as well. BoxPilot itself changes nothing on GitHub.
- Updates has a Schedule tab: an update window, 04:30 to 06:30 unless you change it, in which security updates, patch releases of apps and command-line tools, and Node.js install themselves. One at a time, never while another job runs, with a backup before an app is touched. It is off until you turn it on. Bigger versions, Docker and BoxPilot itself wait for you, each with the reason beside it, and you get one message afterwards when something was updated or went wrong.
- An app's new version no longer waits for BoxPilot's next release. BoxPilot reads the list of app images from its GitHub repository every hour and offers the newer ones in Apps and Updates. The list can only name another build from the same publisher, pinned by its digest. An app that needs other settings too still comes with BoxPilot's own update, and its row says so.

## 1.270.5 (2026-12-23)

- Forgejo can be installed again. The 16.0.2 image had been deleted from its registry, so a new install stopped with "manifest unknown". It is 16.0.7 now, which also closes two critical holes: a crafted template repository or a crafted patch could run commands where Forgejo runs. If you have Forgejo, update it from Apps.

## 1.270.4 (2026-12-23)

- Search (Ctrl+K or Cmd+K): in a window less than about 700 px tall the box ran past the bottom of the screen, with its last rows out of sight. It ends above the edge now.
- The public demo: the "Demo world" bar no longer covers the buttons at the bottom of a panel, an approval or the search box, on a phone or a desktop, and its last link no longer runs off a phone's screen. Nothing changes on a server, which has no such bar.

## 1.270.3 (2026-12-23)

- Settings, People: what you type under "Add a person" while the person before is still being saved stays. The whole form was emptied when that save finished.

## 1.270.2 (2026-12-23)

- Approvals: Escape pressed just as a job starts running closes the dialog and leaves the job to run, as "Keep working" does. The page could take it for a cancelled approval, put its form back over the running job and miss how the job ended.
- Apps: the approval for Delete data says how many backups are kept even when you press the button before the app's sheet has counted them. Pressed that early, it did not mention them.
- Settings, People: a role you choose for someone while another change is still being saved is asked about next. It was dropped when the first change finished.
- Escape closes a sheet, and a letter key on the Phosphor look's Home starts the fix it is shown beside, from the moment they are drawn. On a busy device the first press could do nothing.

## 1.270.1 (2026-12-23)

- Site traffic: an address you are typing under "Your own addresses" stays when the page reads its data again. While a read of Cloudflare was running it was wiped every 5 seconds.

## 1.270.0 (2026-12-23)

- BaselineWatch 0.61.1: visitors no longer see the owner's pages in its menus, and Triage, Digest, Branding, The server's network and History ask for your sign-in. The News leaves out CVEs that are only newly critical, and the vulnerability pages take less work to serve. Its dependencies are updated for 16 security alerts.

## 1.269.0 (2026-12-23)

- Two servers backing up to one cloud folder no longer get each other's data. Every backup now records which server made it; a fetch or a restore uses only the backups of the server that made the snapshot, names any other server it passed over and lets you choose it, and retention never removes another server's. A new cloud destination gets a folder of its own for each server, and Backups says when a folder holds more than one server's copies. Servers already using the shared folder, and backups made before this, keep working.

## 1.268.0 (2026-12-23)

- **Replacing a drive**: a second copy onto the new drive used to keep files deleted from the old one since the first copy, and the swap brought them back, so an app's database could return to an earlier state. The copy now sets those files aside, compares both sides before the swap, and stops when the old drive drops off, when files no longer match, or when Docker cannot say which apps use the drive. A copy onto exFAT, FAT or NTFS says that links, owners and permissions are lost there. If you swapped a drive with 1.267.1 or earlier after copying it more than once, look for files you had deleted.
- **Agents and Claude**: what an agent kept on the local model says no longer reaches Claude through another agent's follow-up, conversation, notes or cards. A run that is given such words stays on the local model and says why.
- **Agents' cards**: a card is checked before it is shown. A step for an app or service that is not on the server is left out, with everything after it, and a step that erases a disk is proposed only when a person asked for it and is named in the card's title. Taking a permission away from an agent now also stops its queued and running work, only the owner can start the agents again after the kill switch, and a pause no longer fails a plan.
- **Audit and Site traffic** say what they could not read instead of "nothing to fix". A service that fails is tried again after one hour, then two, then four. The Audit tells you once when a service fails three times in a row, tells you again when a problem that was fixed comes back, and never grades a key that still works as harmless.
- **Restoring settings**: restored firewall rules take effect during the three minutes in which you can still go back, and a restart in that time puts the old network and firewall settings back.
- **Restoring apps**: a restore uses the backup drive's copy when the local one is damaged, and a restore that is refused starts the app again. Archives that cannot be used no longer hide good ones in the cloud folder.
- **Read tokens** (Settings) work only while the person who made them is an owner here. A token made by an account that was turned off or is no longer an owner stops working, and the list says so.
- **Sign-in limits** count each device on your tailnet by itself, so one device can no longer use up everyone's tries, and guesses sent all at once count one by one.
- **Moving an app's data** that now sits in a home folder, the backups or another guarded place needs the owner's approval. An operator could approve it alone before.
- **New alerts**: BoxPilot's own HTTPS certificate could not be renewed, and a failing SATA disk that is asleep between checks. A disk that sits right at its limit is announced once, not each time it crosses.
- An automation started by an alert runs when the problem returns during its waiting time, and an app you stop yourself after an update is no longer rolled back and started.

## 1.267.1 (2026-12-21)

- Build and test tools updated (Vite 8.4, TypeScript 7.1, Vitest 5.1, ESLint 10.17, cross-spawn 7.1.2), which closes BoxPilot's six Dependabot alerts. All six were in tools used only to build and test; nothing on the server or the page changes.

## 1.267.0 (2026-12-21)

- Site traffic can show how much of the last 24 hours was your own use: under Reading, list your home connection's public address (the page links ifconfig.me to find it), and each site's 24-hour requests say how many of them were yours. Cloudflare's daily figures cannot leave an address out, so the 30-day figures still include you.
- BaselineWatch 0.60.0: a new optional setting, **Addresses not counted as visitors**, leaves your own home connection out of its Visitors page. Behind the tunnel your reading arrived as a public address and counted like a stranger's.
- Repair stops checking on a running job while its browser tab is hidden, and catches up within ten seconds of being shown again. A tab left open on the hosted demo had been asking every ten seconds around the clock.

## 1.266.0 (2026-12-21)

- BaselineWatch 0.59.0: it answers a repeat of its vulnerability table or CSV from memory for five minutes, so a scraper that sends a cookie to get past Cloudflare's cache no longer costs the server a database query and a page render each time.
- The Audit can ask Google whether a leaked Google API key is yours. Save a Google Cloud service account under Audit, Setup (it needs only the read-only **API Keys Viewer** role on your projects; the page links each step), and each Google API key GitHub finds is looked up with Google: one in your project is critical and links that project's credentials page, and one that is someone else's or not a real key at all is low, with the alert to close. The key's value goes to Google for that one question and is never kept. The command-line audit takes `--google-key-file` for the same.
- The audit reads where each committed-secret alert was found and who made that commit, and calls one that sits only in a secret scanner's ignore list, in tests, in examples or in vendored code, or that came with someone else's commit to your own repository, "probably not a live key": low instead of critical, with the alert to close as "False positive" or "Used in tests". A key GitHub found still working stays critical. The value is still never read.
- Telegram is no longer offered as a place to send alerts. A Telegram target saved before this counts as no target; pick ntfy, Gotify, a webhook, Discord or Matrix in Settings → Notifications.
- The Audit page downloads its report as one HTML page you can open anywhere (findings with the same problem on one card, filters, search, and boxes to tick off as you fix things), with **Download as Markdown** beside it. Each finding is now headed by what is wrong ("Push protection is off") rather than by what the check wants, and a leaked key's fix links the page where that kind of key is rotated (Google Cloud, AWS, GitHub, Cloudflare, Stripe and others) before the alert to close. A Cloudflare account's tokens are named by the account rather than its ID; their findings show once as new and once as not checked on the first run after the upgrade. The command-line audit takes `--html` for the same page.

## 1.265.0 (2026-12-20)

- New **Site traffic** page (owner only): how much each of your websites is used, as Cloudflare saw it in front of the site, for every domain on your Cloudflare account wherever the site runs (this server, a Worker, Pages). Visitors a day, page views, data sent and how much of it came from Cloudflare's cache, the last 24 hours by the hour, a year of history by week, the countries and browsers people come from, the busiest pages, and each site's usual day: a day with twice its usual visitors is marked busier. It reads every 6 hours (3 to 24, or only when asked) with the Cloudflare API token saved for the tunnel, which needs `Zone · Analytics · Read` added; the page says how when it is missing.

## 1.264.0 (2026-12-20)

- New **Audit** page (owner only): BoxPilot reads your Cloudflare account and your GitHub repositories with two tokens that can only read, on a schedule you set, and lists what to fix, worst first, each with the steps and a link to the page where you make the change. It covers each domain's SSL, TLS, HSTS, DNSSEC, AI-crawler and mail settings, DNS records that give away an origin address, WAF skip rules, Workers and how each is reached, tunnels, API tokens, and each repository's Dependabot, secret-scanning and code-scanning alerts. A token that can change anything is refused when it is saved, and nothing on the page can change Cloudflare or GitHub. New high or critical findings send a notice, and the Audit Advisor agent reads the findings and writes the fixes in order. The same checks run without BoxPilot on Linux, macOS and Windows: `node packages/audit/src/cli.mjs` (packages/audit/README.md).
- The hosted demo opens in the Command Center look, light, on a browser's first visit; Settings → Appearance still switches to Home + Ops, dark or any other look, and the choice is kept. Its bottom bar links the presentation demo on getnerp.com.

## 1.263.0 (2026-12-20)

- The catalog follows five images their publishers rebuilt without changing the version: Deluge 2.2.0 (LinuxServer build ls390), Guacamole 1.6.0, InfluxDB 2.9.1, Monica 4.1.2 and phpMyAdmin 5.2.3. An installed one offers the update on its card; nothing about how it runs changes.

## 1.262.0 (2026-12-20)

- BaselineWatch 0.58.0: it keeps idle connections open longer than the Cloudflare tunnel does, which stops the "Unable to reach the origin service" errors the tunnel logged when it reused a connection the app had just closed, and it stops its fourteen Reddit sources, which Reddit has refused since 2026-11-17.

## 1.261.0 (2026-12-20)

- A failing drive's notice under Storage → Drives now offers Copy to another drive: it copies everything onto an empty drive BoxPilot mounted (or a new folder on one) with rsync, lists each file that cannot be read instead of stopping, continues where it stopped when run again, and compares the copy by size and time or by contents. Put a copy in its place then stops the apps that use the drive, brings over the last changes, and mounts the copy at the old drive's path, so apps, shares and schedules carry on with it; the old drive is kept under a new name, mounted or asleep and safe to unplug. The copy needs rsync, which Updates → Install adds if it is missing.

## 1.260.0 (2026-12-20)

- Power off now really puts a USB disk to sleep: on a real dock, the cache flush 1.259.0 sent just before the sleep command undid it, so the disk lost power while spinning. A disk that is already asleep is left alone, an awake one gets a pause between the flush and the sleep command, and the command is sent again if it does not hold. Storage → Drives gains Safely remove (unmounts a drive, keeps its entry and puts its disk to sleep, so it can be switched off or unplugged), Mount again for a drive of BoxPilot's that is not mounted, and, for a failing disk, what to do next with a short self-test one press away.

## 1.259.0 (2026-12-19)

- Power off (System → Power) puts each spinning disk under BoxPilot's drives to sleep before the power goes, so a USB disk is no longer cut while it spins (which the disk counts as an emergency head retract). The UPS's low-battery shutdown does the same. Power off now checks the drives first and shows, in its approval, the apps it stops, the machines it disconnects from shares, any program that would hold a drive, and a disk that was failing at its last reading. If a drive will not unmount, the server stays on and the job names what holds it, unless "Power off even if a drive is still in use" is ticked. Its log says "shutdown" instead of "reboot".
- Catalog descriptions say what each app is and does instead of a slogan (F*ck The Data Brokers, Linkwarden, Immich, Nextcloud, AnythingLLM, Karakeep, PostgreSQL and others), and the catalog and interface use US spelling ("canceled", "organized", "license", "color").

## 1.258.2 (2026-12-13)

- F*ck The Data Brokers 0.3.0: broker lists import from a CSV or Excel file (a state registry download, with links to each registry, or a list of your own from a template). Each row is checked (free mailboxes, domains that take no mail, duplicates) and imported companies wait for your approval before any letter to them is sent.

## 1.258.1 (2026-12-13)

- F*ck The Data Brokers 0.2.2: Gmail and Proton Mail (through Proton Mail Bridge) are set up from a guide on Your details, up to three more mailboxes are read for replies, a test signs in to the mail servers without sending, and mailboxes with a kept password are read every day.

## 1.258.0 (2026-12-13)

- F*ck The Data Brokers added to the catalog: deletion letters to data brokers from your own mailbox, with deadlines, reply reading, breach and listing checks, and an assistant on Ollama.

## 1.257.2 (2026-12-11)

- Nothing changes on the server. A CI test of the order in which drives and Docker start now takes its times from systemd, since `date` on Ubuntu 26.04 misreports milliseconds.

## 1.257.1 (2026-12-11)

- Copying a folder tree from Windows to a share no longer stops with "Insufficient system resources" (0x800705AA) on Samba 4.22 and later: BoxPilot turns off Samba's directory leases, which made Windows fail to create a folder inside one it had just made. Servers set up before this keep the old setting until the shares are applied again, and the file-sharing check on the Storage page says so.

## 1.257.0 (2026-12-08)

Saved before 1.255.0:

- 1.255.0 tightened several rules for new writes only. Repair now finds what servers saved before it, each with its fix: a notification topic anyone can read (the "boxpilot" topic the form once suggested, or any short topic on a public ntfy server), a Samba share or NFS export of where the backups are kept, and an agent an operator pointed at Claude.
- Settings shows a notification target whose topic anyone can read, and Change fills in a new topic.
- "Update every app" asks for the highest tier among the installed private apps, so an operator can no longer approve a private app's update alone. A schedule that turns high is paused once instead of failing every run.

Firewall:

- "Limit to this LAN" for each rule open to anywhere on a port that is not SSH's, Tailscale's or BoxPilot's own. One job adds the LAN rule, removes the old one in both address families, and puts it back if the removal fails part way.
- A profile's service rules are opened to the LAN only, except services usually reached through a port forward (WireGuard, web, Plex, Syncthing, Minecraft), which stay open to anywhere.

Cloudflare:

- Connect Cloudflare keeps the tunnel the Cloudflare Tunnel app already runs: it becomes BoxPilot's, with its key, routes and names as they are. Before, Connect made a new tunnel and gave the app its key, which took a site on the old tunnel offline.
- A running tunnel the API token cannot reach is not replaced: Connect says so and changes nothing. Replacing it is a choice, through the API only for now, that keeps the old key first.
- Publishing no longer replaces a route or claims a DNS record the tunnel already had, and is refused while the app runs another tunnel than the one recorded.

Agents:

- The `users.access` tool no longer says password sign-in is off while SSH's keyboard-interactive sign-in still takes passwords.

## 1.256.1 (2026-12-08)

- 1.256.0 was tagged and never published: the release workflow could not build its prebuilt tree, because the repository's `CLAUDE.md` is a link. The tree now leaves the repository's own links out. 1.256.1 is 1.256.0 with that fix and one more.
- The independent doctor (`boxpilot-doctor.sh --json`) expects the helper socket as 1.256.0 leaves it, owned by the web service's account at 0600. On 1.256.0 it reported that socket as a failure on every server.

## 1.256.0 (2026-12-08)

Changes:

- A Changes page lists what changed on the server and who changed it, a day at a time: each job when it ended, and each schedule, automation, setting and person added or changed.
- Today opens with what changed since you last looked.
- An alert can be snoozed for an hour, four hours, a day or a week, or switched off, from Settings. It still shows; it is not pushed.
- A failed job's log says why it failed: the step, the lines of output that read like the cause, what to do next, and a button to ask the assistant about it.
- An app's Logs tab can find text, show only errors and warnings, show the lines around a match, copy what is shown, and read the last 1,000 lines.
- Metrics answers "Why is it slow?": what is holding the server up right now, and the processes doing it.
- Repair says when a file BoxPilot writes (SSH settings, fail2ban, the sysctl and NFS settings) was changed outside BoxPilot, and can keep the change.

Protection and sign-in:

- Setup has "Protect this server in ten minutes": a copy kept off the server, the first app backups, a rehearsed restore, alerts on your phone and the recovery kit, in order, each opening the page where it is done. Home shows them as one row until they are done, and says when the owner has no recovery codes saved.
- Storage, Drives says for each disk what would be lost if it died now, and where each piece would come back from.
- The recovery kit can be printed, with a first page for when you are not around: who to call and what they should know.
- A password sign-in can ask for a code from an authenticator app (Settings, Account & sign-in). Passkey and recovery-code sign-ins are not asked for it.
- Signed in with a recovery code, a second recovery code sets a new password (Settings, Password).
- The installer checks the machine first and says every problem at once, before it changes anything; `--check` runs only the check.
- `boxpilot-owner.mjs remove-authenticator <user name>` removes a lost authenticator app from the server's console.

Updates:

- Hold an app at its version from its sheet: Update all and the nightly updates leave it alone until the hold is released.
- A version that started and then failed its health check is skipped, so Update all stops pulling it every night. A version can also be skipped by hand, and offered again.
- For a day after an update, an app that keeps restarting or stops is put back on its earlier version by itself, once, with a notice saying so.
- The update preview links the new version's release notes, and shows them when they are a GitHub release.
- Apps can be checked over HTTP after a start or an update (`health.kind: http`); Homepage, IT-Tools, FreshRSS, Navidrome, ntfy and Audiobookshelf use it.
- "Restart the server if an update needs it" can run every night; afterwards a notice says which apps came back. The Updates page sets it up at 04:00.
- An update to a release installs the tree the release workflow built and tested (`boxpilot-X.Y.Z.tar.gz` on the GitHub Release) instead of building it: no type-check and no development dependencies on the server. It is used only when it matches its checksum, the release and the commit the System page reviewed, and, on a server with a release key, carries that key's signature; otherwise the release is built from source as before.

Upkeep:

- The admin service's socket belongs to the web service's own account, mode 0600.
- The agents runner's key is read as the web service's account and handed to the runner by root, so a link put in its place reaches nothing the web service could not already read.
- Job logs hide the passwords, tokens and private keys a command prints, where they have a shape BoxPilot knows.
- Pages are sent compressed with Brotli where the browser takes it.
- A hosted domain's uptime keeps a week of checks as one entry an hour.
- Old database copies can be removed after every update by a rule the owner sets (System, Housekeeping).
- One rule for how long a password may be, 12 to 256 characters, everywhere a password is set or typed; a password longer than 128 characters no longer fails at sign-in.

People and the house:

- A family status page: one link the owner makes in Settings, People, that anyone can open without signing in to see whether each chosen app is working and how much of the last week it was. It shows no addresses, versions or settings. The key is after `#` in the link, so it is in no server or proxy log, and the server keeps only its digest; a new link stops the old one working.
- Who uses which app (Settings, People): each person's Home shows the apps that are theirs. An app that signs in with BoxPilot turns away anyone its rule leaves out, at the consent screen, the token exchange and userinfo. Owners use every app.
- Users & SSH lists each account's SSH keys and removes one, keeping at least one way in for an administrator.
- System, Power has "Power off" beside restart, with a typed confirmation.
- A second notification target, and presets for Discord, Telegram and Matrix. An alert goes to both targets; one that refuses does not stop the other.
- Settings, Appearance has larger text (two steps), stronger contrast (also when the device asks for it) and a colour-blind-safe status palette (good in blue), over every look. The dock and top bar drop what does not fit rather than running off the edge.

Data moves and automations that react:

- An automation can run when a health condition arrives (the root disk nearly full, a container that keeps restarting, a disk's SMART problems, and ten more), at most once an hour and six times a day. Six ready-made ones react this way out of the box.
- A dry run says what an automation would do, step by step, and what would stop it, without running anything: from its card, or from the builder before it is saved.
- An app's data folder can be moved to another drive from its settings: the app is stopped, the folder copied and counted on both sides, and the app started on the copy. The old folder stays until you remove it; a copy that does not match is taken away and the app starts where it was.
- Storage, Drives runs a SMART self-test now or every Sunday at 03:30, and shows each disk's latest result. A failed self-test raises the disk's SMART alert.
- Backups has a Policy tab: for app backups, the database, snapshots, the backup drive, the copy to another machine and the cloud copy, how often each runs, how many are kept, where, and when it last ran.
- Backups, Restore can apply a restore's network settings and firewall rules. The old files are kept and put back by themselves after three minutes unless you press "Keep these settings", and at once if the server loses its default route.
- Read-only API tokens (Settings, Credentials) read the server's status, apps and drives, and Prometheus `/metrics`. A token opens nothing else, is shown once, and only its digest is kept. See `docs/READ-API.md`.

Agents:

- The morning digest is two sentences from the agent and a line for each thing it checked. A morning it did not finish shows the last one it wrote, and says why.
- An agent's limits and doubts are one card that keeps up with its latest run, with the fix on it, instead of a card a run.
- The Usage tab sets how far BoxPilot may raise an agent's limits on its own when its scheduled work keeps running out.
- Agents can read how fast each app's backups grow and what is open to whom on the network. The Evaluation tab shows an agent's last 30 days of work beside its questions.
- Eight new templates: Restore Prover, First Hour Guide, Change Narrator, VM Keeper, DNS Resilience Watch, Media Librarian, Docker Tidy and Shares Helper. Media Librarian asks which media server and drive when it is made.
- A change to a template reaches the agents made from it: what their makers left alone is brought in at start-up, and what both changed is shown on the agent's page under "Behind its template" to keep or take.
- Agents can read the setup checklist, what changed since a given time, the virtual machines, DNS with this server off, an app's disk use, the Docker stacks BoxPilot did not start, and the file shares.
- Agents know BoxPilot's own pages and operations. `help.where` answers "where do I..." with the page, the feature to type into the search bar, and the operation that matches with its tier; `docs.search` also finds each page, each area of operations, and these release notes up to the installed version.
- A plan a person dismissed is not proposed again by the same agent for 14 days.
- Each agent's limits are shown against its recent runs, and a limit can be raised from the card a run stopped on.
- An agent's tools are fixed per kind of run, so the model server can reuse the start of the prompt; no planner step where the steps name the tools.
- The Builder can be finished: every field it asks for can be saved and checked before the agent runs.
- The templates hold to their own rules: each one's steps name only tools it is allowed to use.
- Agents are graded on the job they do, not on how closely the answer echoes the question.
- A card reaches a person once: the bell and the agent's page say who it waits for.
- Answers can be found again, shared, and asked about.
- A hand-off carries the question, and a follow-up starts from the first run's work.
- Training uses only examples the gate does not grade, and an adapter is used only after it passes on three runs.
- Agents are shared fairly between the people who ask them.
- The Agents tab shows the agents first.
- Server docs for every role, edits that are kept, page names in answers, the pages a change started from, and a disk space forecast.
- Tech Support and Documentation Writer templates, and asking an agent from a row on a page.

## 1.255.0 (2026-12-02)

- Approvals are checked when they are given, and results say what happened.
- Checks that hold the line against the recurring findings of the November audit.
- Today, Home and the bell agree with what happened.
- BoxPilot stays honest and useful on a bad day.
- The network settings do what they say.
- Every backup copy can be restored on the worst day.
- Boundary gaps left open by the previous stack are closed.

## 1.254.0 (2026-11-21)

- FinancialAuthority pinned to 0.10.13.
- SecurityX updated to 0.10.0, now named Porchlight.

## 1.253.0 (2026-11-19)

- SecurityX 0.6.0: scan history, notes and This Mac.
- SecurityX 0.7.0: investigate a proven domain with a model.

## 1.252.0 (2026-11-18)

- SecurityX 0.4.0: fetch from GitHub and model analysis.

## 1.251.0 (2026-11-18)

- SecurityX 0.3.0, with its optional local model.

## 1.250.0 (2026-11-17)

- SecurityX image 0.2.2.

## 1.249.0 (2026-11-17)

- SecurityX image 0.2.1.

## 1.248.0 (2026-11-17)

- SecurityX added to the catalog.

## 1.247.0 (2026-11-17)

- Private apps: a catalog kept on the server, and a registry sign-in for their images.

## 1.246.0 (2026-11-17)

- BaselineWatch image 0.57.2.

## 1.245.0 (2026-11-17)

- BaselineWatch image 0.57.1.

## 1.244.0 (2026-11-17)

- BaselineWatch image 0.56.0.

## 1.243.0 (2026-11-12)

- A prompt that fits the model's context, and the Agents page in plain words.

Earlier versions are listed on the GitHub releases page.
