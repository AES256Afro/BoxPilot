# Architecture

BoxPilot manages one Ubuntu server from a browser. At its core it runs as two processes on that server: a
web service that never has root, and a helper that does; three smaller units, each off until the
owner turns it on, are listed under Processes. Everything the owner asks for becomes a
declared *operation*, staged as a durable *job*, approved according to its risk tier, and carried
out by the helper.

## Processes

```text
Browser  ──HTTPS over Tailscale (or plain HTTP on the LAN)──┐
                                                            v
                                    boxpilot.service  (user: boxpilot, no root)
                                      · Express API + the built UI
                                      · SQLite: accounts, sessions, jobs, approvals, audit, settings
                                      · read-only host collectors: systemd, interfaces, routes,
                                        resolvers, listening ports, lsblk, Docker, Tailscale
                                      · the operation registry, the list of everything BoxPilot can do
                                            │
                                            │ one request per job, over a Unix socket (0600, the web user's)
                                            v
                                    boxpilot-helper.service  (root, heavily sandboxed)
                                      · validates the request against the same registry
                                      · deploys catalog apps with Docker Compose
                                      · reads root-only state; writes root-only files
                                      · PrivateNetwork, PrivateDevices, ProtectSystem=strict
                                            │
                                            │ for work that needs the network or real devices
                                            v
                                    boxpilot-run@<uuid>.service  (root, one-shot per task)
                                      · a fixed task table in server/tasks/index.mjs
                                      · apt, ufw, systemd units, fstab and mounts, Samba/NFS,
                                        LVM, UPS, fail2ban, rclone, Tailscale, the self-update
```

The web service is the only process the browser talks to. It has no root of its own (user
`boxpilot`, no capabilities, `ProtectSystem=strict`), so every change to the host is a request it
sends to the helper. The helper's socket is owned by the web service's account at mode 0600
(`server/helper-socket.mjs`), and being able to open it is the whole check of who is asking.

For each request the helper checks the protocol version, that the id is a UUID, that the operation
is in the registry, and that the parameters fit that operation's spec
(`validateHelperRequest` in `server/helper-protocol.mjs`). It does not check who asked, their role,
the operation's risk tier, a password or passkey, a typed confirmation, or that a job was approved.
All of those are checked in the web service before it sends the request (`server/jobs.mjs`,
`server/ops/escalation.mjs`), and the helper runs what arrives.

So the web service's account is root-equivalent by way of the socket (`rootEquivalentGroups` in
`server/tasks/users.mjs` lists `boxpilot` for this reason). Registered operations include editing an
app's compose file, adding a Linux account and its SSH key, and restoring the database, so code
running as that account can take the server with requests that all pass validation. The tiers,
roles and approvals guard against mistakes and against a viewer or operator doing an owner's work
through the web service. They do not guard against code running as the web account.

What does limit that account: it cannot act as root directly, only ask for a registered operation
with parameters inside its spec; the helper itself has no network and no real devices
(`PrivateNetwork`, `PrivateDevices`); and work that needs either goes to a one-shot unit whose task
table is fixed at build time.

Three more units are installed with BoxPilot and stay off until the owner asks for them:

- **`boxpilot-agents.service`**, the agents' runner (ADR-005). It is enabled when the owner turns
  Agents on, runs as its own user (`boxpilot-agents`) and asks the web service for work with a
  token root hands it at each start (`scripts/boxpilot-agents-token.mjs`, read as the web user,
  never through a link); the local model server is its child. It is capped (four processors in
  the background, up to eight while you wait, 12 GB of memory, no swap) and may reach this machine only (`IPAddressAllow=localhost`).
- **`boxpilot-model-gateway.service`**, the one process that holds the Claude key (ADR-013). It is
  enabled when the owner connects Claude, runs as `boxpilot-model-gateway`, and gets the key from a
  root-only file through `LoadCredential`. The web service reaches it over a Unix socket; it sends
  to api.anthropic.com alone, keeps its own count against the monthly cap, and cannot read the web
  service's or the helper's files.
- **`boxpilot-heartbeat.service`** and **`.timer`**, the heartbeat to the owner's dead man's switch.
  The timer is off until the heartbeat is turned on in Settings; then every five minutes (unless
  changed) the one-shot service makes one request, ten seconds at most and never retried. It runs
  as root with no capabilities, enough to read the credential store and nothing else.

## Operations, jobs, approval

An **operation** ([`server/ops/`](../server/ops)) declares an id, a risk tier, a parameter spec (types, patterns, limits) for
its parameters, what it does, and how to verify it. Nothing that is not declared can run. Each
one carries:

| Field | Meaning |
| --- | --- |
| `risk` | `low` runs on one click, `medium` shows a preview to confirm, `high` asks for the owner password |
| `readOnly` | inspections; they answer immediately instead of becoming a job |
| `minimumRole` | `owner` for anything that sends data off the box |
| `confirm(parameters)` | text the approver must type. The disk path, the app id, the VM name |
| `parameters` | field types, patterns, limits; `secret: true` fields, and the manifest's password entries inside a `secretEnvOf` field (an app's `values.env`), never reach the database |

An operator approves low- and medium-risk work alone, so the tier follows what an operation acts
on, not only what it is ([ADR-015](DECISIONS.md)): risk hooks in
[`server/ops/escalation.mjs`](../server/ops/escalation.mjs) raise a medium operation to high for the
targets a high one guards. A share inside a login account's home, a protected package, the backup
destination, BoxPilot's own tailnet address, an app data folder outside `/mnt`, `/media` and `/srv`.
Jobs, schedules, flows and the agents' plans all take the tier from them, and a hook can only raise
it. `server/ops/escalation-inventory.test.mjs` fails until every operation an operator may approve
alone that takes free-form input has a hook or a written reason it needs none.

A change becomes a **job**: staged with its parameters pinned, approved, then run. The job records
its steps, its output, and an audit entry; the Activity drawer follows it live. Approval is the
single gate, the same checks apply whether the request came from the UI, a schedule, or the API.

Secrets given to a job (a share password, a cloud key) stay in memory. The database holds
`"[secret]"` in their place, so a backup of BoxPilot's own database never carries them. Where a
secret can sit is answered by one function, `secretPaths` in `server/ops/registry.mjs`, from the
parameter spec: jobs stage what it finds, and schedules and flows refuse to store it.

## Applications

A catalog app is a YAML manifest plus a Compose template ([`catalog/`](../catalog)). Install,
update, reconfigure, back up, restore and uninstall are generic: no app has its own code path.
Manifests are validated strictly. Unknown keys are errors, image tags are pinned, and an app that
reaches the Docker socket, the host network, or kernel capabilities cannot be marked low risk. An
app handed the Docker socket to write to, or a writable folder that holds the backups, is high risk.

Each app lives in `/var/lib/boxpilot-managed/catalog/<id>/` with its own `.env`, Compose file and
volumes. Ports bind to the LAN address or to loopback, as the manifest says.

The owner's own apps, whose images are private, are **private apps** (ADR-019). Their manifests are
kept on the server in `/var/lib/boxpilot-managed/private-catalog`, never in this repository, and the
catalog service merges them in, each tagged `source: private`, so the web service and the helper list
the same apps. Ids start with `private-`, images are pinned by digest, and only the owner adds or
removes one. Their pulls, and only theirs, use the registry sign-in the helper keeps in
`/var/lib/boxpilot-managed/registry-auth`.

## Concurrency

The helper runs one operation at a time *per subject*: one lane per app, one per VM, one shared
lane for host-level work (apt, systemd, storage, firewall, users), and an exclusive lane for
whole-box operations such as a machine snapshot, which runs alone. Two apps can install at once;
two operations on the same app never overlap.

## Identity and roles

Sign in with a local password, a passkey, a **Tailscale** identity, or **GitHub** (device flow, no client
secret, no callback URL). Identities are linked per account: a login signs in as the account that
linked it. The first Tailscale sign-in in a browser also asks for the password once, because
anything able to reach the loopback port could otherwise claim a tailnet address.

| Role | Can |
| --- | --- |
| owner | everything, including settings, people, and high-risk approvals |
| operator | stage and approve low- and medium-risk work; not settings or people |
| viewer | look; run read-only inspections |

Sessions are cookies (`HttpOnly`, `SameSite=Strict`, `Secure` behind TLS) with a CSRF token
required on every change. Repeated wrong passwords throttle that account.

A session lasts twelve hours from its last use, and use keeps it alive for at most three days
from the sign-in. `GET /api/v1/auth/status` answers with `expiresAt` (when it ends if nothing
else happens) and `sessionCap` (the latest it can ever be renewed to). A request that renews it
answers with the headers `X-BoxPilot-Session-Expires` (the new end) and `X-BoxPilot-Session-Cap`
(the same cap), both ISO times, so the page can tell "ends because it was not used" from "you
signed in three days ago".

When the admin service (the root helper) does not answer, an API error carries `code`
`helper_unavailable` (nothing to connect to: nothing ran), `helper_timeout` (no answer in time)
or `helper_closed` (the connection dropped partway), with an `error` in plain words. The socket's
own text stays in the web service's log, never in the response.

## What is written where

| Path | Contents |
| --- | --- |
| `/opt/boxpilot` | the release; replaced wholesale by an update, with the previous tree kept for rollback |
| `/var/lib/boxpilot` | SQLite database, job logs, audit log (the boxpilot user only) |
| `/var/lib/boxpilot-managed` | app projects, app backups, machine snapshots |
| `/var/lib/boxpilot-managed/private-catalog` | private apps' manifests (root:boxpilot, 0750/0640: the web service reads them, only the helper writes) |
| `/var/lib/boxpilot-managed/registry-auth` | the registry sign-in private apps pull with, a Docker client config (0700/0600, root) |
| `/etc/boxpilot/secrets` | credentials for shares and cloud destinations (0600, root) |
| `/run/boxpilot` | the helper socket and one spec file per running root task |

## Updating

*System → BoxPilot update* checks GitHub for a newer release. The update downloads the reviewed
commit (not the tag, which can move), builds it, swaps `/opt/boxpilot`, restarts both services and
health-checks the result, rolling back to the previous tree if the new version does not answer.

## Reading further

- [ADR-001](DECISIONS.md). Why risk tiers replaced password-for-everything
- [Roadmap](ROADMAP-V2.md). What exists and what is next
- [Backups](BACKUPS.md) · [Recovery kit](RECOVERY.md) · [Virtual machines](VIRTUALIZATION.md)
