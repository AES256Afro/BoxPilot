# Recovery kit

*Repair → Rebuild checklist* answers one question: **if this server died tonight, what
could you actually get back?** It reads what BoxPilot has recorded and says, per area, whether
recovery is covered, needs a decision from you, or is not set up at all.

## What it checks

| Area | Covered when |
| --- | --- |
| BoxPilot's database | a verified snapshot exists, ideally copied into the independent encrypted repository |
| BoxPilot itself | the release and install notes are recorded. You need them to rebuild the server |
| Catalog apps | every installed app has a backup recorded |
| A copy off this server | a backup drive, another machine over SSH or a cloud bucket holds a copy that is not behind the newest backup |
| Virtual machines | every VM has a retained encrypted copy |
| Host prerequisites | the packages BoxPilot depends on are present |

Each item comes with the next action, and a link to the page where you would take it.

## The order to recover in

1. **Get the server back.** Install Ubuntu Server, then BoxPilot at the release the kit names.
2. **Get back in privately.** Bring up Tailscale and sign in. No backup holds the old server's place
   on your tailnet, so this one joins as a new machine: remove the old one in Tailscale's admin console
   first, or the new one gets a different name.
3. **Bring the backups back.** Plug in the backup drive and mount it on the *Storage* page;
   *Backups → Restore* then finds the snapshots on it. With no drive, copy the backups back from the
   other machine over SSH, or from the cloud with rclone ([Opening the cloud copy without
   BoxPilot](BACKUPS.md#opening-the-cloud-copy-without-boxpilot)), into the same folders on this server.
4. **Restore the machine snapshot.** *Backups → Restore*: pick the newest snapshot. It reinstalls the
   apps with their settings and secrets and restores each app's data from its newest verified backup
   on this server or the backup drive (or beside the snapshot), even one taken after the snapshot, and
   falls back to the archive the snapshot lists when none checks out; the restore says which newer
   backups it passed over and why. Untick *Use each app's newest backup* on the Restore tab to use only
   the snapshot's own. Only backups the snapshot's own server made are used; another server's in the
   same place are named, and you can choose them instead. Network, firewall, fstab, VM definitions and BoxPilot's database copy are
   unpacked beside the snapshot for you to look at and apply yourself.
5. **Put BoxPilot's database back.** *Backups → This server → Restore the database copy*: choose the
   copy the snapshot restore staged, or a newer verified database backup from the drive. BoxPilot then
   knows your accounts, schedules, destinations and history again; sign in with the password you had
   then. By hand instead, at the server's console:
   1. `sudo systemctl stop boxpilot`
   2. Find the staged copy: `/var/lib/boxpilot-managed/machine-snapshots/restored/<time>/controller/`
      holds `boxpilot.sqlite3` and its `manifest.json`. Check that `sha256sum boxpilot.sqlite3` matches
      the `checksumSha256` in the manifest.
   3. Copy it over `/var/lib/boxpilot/boxpilot.sqlite3`, owned by `boxpilot:boxpilot`, mode `0600`, and
      delete the `boxpilot.sqlite3-wal` and `boxpilot.sqlite3-shm` files beside it.
   4. `sudo systemctl start boxpilot`

   The encrypted `restic` copy of the database is for when the drive's copies are gone too; restoring
   it is a console procedure ([database recovery runbook](CONTROLLER-BACKUPS.md#manual-recovery-runbook)).
6. **Set up again what the backups do not hold.** The snapshot and the database bring back your apps,
   their data and BoxPilot's own records, not the rest of the server. The list is under
   [What a rebuild does not bring back](#what-a-rebuild-does-not-bring-back).
7. **Check each app's data.** Open each app and check its data is there and how recent it is. If the
   restore passed over a newer backup you want (one an earlier BoxPilot wrote, say), restore it from
   the app's *Backups* tab in *Apps*.
8. **Restore virtual machines** from their encrypted copies, into stopped clones with no network.
9. **Check everything is healthy**, then download a fresh kit and keep it elsewhere.

The kit you download prints these same steps, so the copy you keep off the server is enough on its own.

## What a rebuild brings back

| From | Comes back |
| --- | --- |
| The machine snapshot | each app's `compose.yaml`, `.env` and settings, and its data from the app's newest verified backup |
| The machine snapshot, unpacked for you to apply | netplan, the firewall's rules (`user.rules`, `user6.rules`, `ufw.conf`), `fstab`, each VM's definition |
| The database copy | BoxPilot's accounts and their passwords, schedules, automations, settings (the notification targets among them) and history |
| A VM backup | the VM's disks |

## What a rebuild does not bring back

No backup BoxPilot makes holds these: not the machine snapshot, not the database copy, not the
copies off this server. Each is set up again by hand.

| What | Where it lived | What to do |
| --- | --- | --- |
| Linux accounts and their SSH keys | `/etc/passwd`, each home folder's `.ssh/authorized_keys`, `/etc/ssh/sshd_config.d/00-boxpilot.conf` | *Users & SSH*: add each person again with their SSH public key, and set whether SSH takes passwords again |
| Windows shares and each person's share password | `/etc/samba/smb.conf` and Samba's own password store | *Storage → File sharing*: make each share again, and add each person again with a new share password |
| NFS exports | `/etc/exports.d/boxpilot.exports` | *Storage → File sharing*: make each export again |
| The local certificate authority and BoxPilot's certificate | `/etc/boxpilot/tls` | *Network*: set up HTTPS again, then install the new authority on every phone and computer that trusted the old one |
| Where BoxPilot listens | `/etc/boxpilot/boxpilot.env` | The installer writes a new one. Whether BoxPilot answers on your network, and not only the tailnet, is chosen again on *Network* |
| Saved credentials: the Cloudflare tokens, the heartbeat address, the audit's tokens, the agents' Zulip bot key, anything under *Settings → Credentials* | `/var/lib/boxpilot-managed/credentials.json` | Connect Cloudflare again on an app's *Tunnel* tab, set the heartbeat address again in *Settings*, connect the audit and the Zulip bot again, and save each of your own credentials again |
| Private apps' manifests and the registry sign-in they pull with | `/var/lib/boxpilot-managed/private-catalog`, `/var/lib/boxpilot-managed/registry-auth` | *Apps → Private apps*: add each manifest and the sign-in again, before you restore those apps |
| The VPN profile apps share | `/var/lib/boxpilot-managed/vpn-profile.json` | *Network*: save the provider's settings again |
| The release key updates are checked against | `/var/lib/boxpilot-managed/release-signers` | *System → BoxPilot update → Release key*: paste it again. Until then an update is installed without checking who signed it |
| The key *Sign in with BoxPilot* signs with | `/var/lib/boxpilot/oidc/signing.key` | Nothing to set up: BoxPilot makes a new one, and people signed in to an app through it sign in again |
| The server's place on your tailnet | Tailscale's own state, outside BoxPilot | Remove the old machine in Tailscale's admin console before step 2, or the new one gets a different name |

## Keep these somewhere else

The kit is a readiness report, not a backup. It deliberately contains no credentials, no database,
no app data, and no keys. Download it (JSON or Markdown) and keep it with the things BoxPilot
cannot hold for you:

- the recovery password for the encrypted `restic` repository;
- the cloud copy's encryption passphrase, the one you typed when you set up the cloud destination;
- the credentials for the destination off this server (SSH key or cloud keys);
- your Tailscale account access, and your GitHub account if you sign in with it;
- the tokens BoxPilot holds for other services (Cloudflare, the heartbeat address, the audit's
  tokens, anything under *Settings → Credentials*) and your release key, or the means to make new ones;
- each person's SSH public key, and a list of the Linux accounts, Windows shares and NFS exports on
  this server;
- your router's configuration, which BoxPilot never touches.

Without its password or passphrase, an encrypted copy is unreadable. By you as well as by anyone
else. The kit also prints the rclone settings that open the cloud copy on any machine, with no
BoxPilot needed.

## What it does not do

The kit only reports. It cannot start a backup, install anything, or change the server; every
action it recommends is a link to the page where you decide. That is deliberate: a readiness check
that quietly fixed things would tell you less about the state you are actually in.
