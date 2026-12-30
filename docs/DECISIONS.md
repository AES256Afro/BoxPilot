# Architecture decision records

Short, dated records of decisions that change the product's direction. Newer entries supersede older ones where they conflict. Add a new entry rather than editing an accepted one.

---

## ADR-001: BoxPilot is a point-and-click server setup tool; risk tiers replace universal password approval

**Date:** 2026-08-19 · **Status:** Accepted · **Supersedes:** the "safety-first control plane" framing in the pre-0.62 `README.md` and `docs/ROADMAP.md` phases 0–9 where they conflict.

### Context

Through `0.61.0` every host mutation, including low-impact actions such as restarting a managed container, followed the same path: create an immutable plan, stage it, navigate to Repair Center, re-enter the owner password, approve, verify. Each operation was a fixed, argument-less helper call with hand-written boundary prose and a bespoke systemd unit. The result:

- ~550–650 LOC across ~13 files per new privileged operation; ~700–900 LOC per new application.
- Three applications and five package repairs after ~39k LOC.
- No uninstall, no configuration editing, no updates, no general package or service management, no installer, no first-run wizard.
- Operator copy and API values written as disclaimers about what the product refuses to do.

The owner's goal for the product is the opposite: open the app on a fresh Ubuntu Server and point-and-click through updates, dependencies, application and platform installs (Pi-hole, dashboards, VMs for projects), uninstalls, configuration changes, backup, and fast redeploy, with GitHub and Tailscale identity. See `docs/ROADMAP-V2.md`.

### Decision

1. **Product goal.** BoxPilot is an all-in-one, point-and-click setup and management tool for a fresh Ubuntu Server. Capability breadth and low friction are first-class goals. Safety is delivered through *previews, audit, checkpoints, and undo*, not through refusing to act.
2. **Risk tiers replace password-per-action.** Every operation declares a risk tier:
   - `low`. Read, start/stop/restart, refresh, view config: one click, audited.
   - `medium`. Install/uninstall-keep-data, apt install/upgrade, create VM, edit config: one confirmation showing a plain-English preview of what will change.
   - `high`. Uninstall with data purge, DNS cutover, disk format, VM delete, firewall/SSH changes, restore over live data: password (or passkey) plus typed confirmation.
   A successful password unlocks a short **elevated session** (default 10 minutes) so batch setup does not re-prompt. An "always ask" setting restores today's behaviour for operators who want it.
3. **One operation registry.** Operations are declared once (`id, title, risk, params schema, privileged, readOnly, timeout, run, verify, rollback`). The helper allowlist, read-only set, timeouts, parameter validation, job execution, and UI affordances derive from the registry. The three hand-synced allowlists and the per-type ternary chain in `server/jobs.mjs` are retired.
4. **General primitives are in scope.** apt, dpkg, systemd, reboot, docker/compose, ufw, users/SSH keys, netplan (validated), tailscale, and managed-path file edits are legitimate helper operations, each parameter-validated and audited.
5. **Data-driven catalog.** Applications are YAML manifests plus a compose template and optional hooks, deployed by one generic deployer with install / uninstall / update / reconfigure. App-specific JavaScript is the exception, not the rule.
6. **Copy describes what happens, not what is refused.** Operator-facing text names the action and its effect. Boundary disclaimers move to `docs/SAFETY.md` if they are needed at all.
7. **No personal host data in the repository.** Hostnames, MACs, LAN layouts, and router models belong in placeholders or ignored `*.local.md` files.

### Left to the owner

- **Connectors' tokens** live in the root-owned credential store (M13.7) and are read only inside the
  `agents.connector.sync` task; each sync is a low-risk job the owner approves or schedules.

- **Studio or llama.cpp's server alone.** The `llama-server` Unsloth installs can serve the model by
  itself: MIT, no Python, 0.00% idle, a second to start, but without Studio's tool-call healing,
  per-model settings and idle unload, and measured for embeddings rather than chat. The runtime has a
  `llama-server` driver so the choice is a setting, not a rewrite; Unsloth stays the default.
- **Pinning.** Unsloth's installer always takes the newest release, and the spike found the docs
  lagging the code. BoxPilot keeps the installer's SHA-256 and the release it installed and says
  when that is not 2026.9.12; a pinned install, or the spike's slim image built from a known release,
  with the spike's workflow rerun before moving, is the owner's call.
- **How many processors.** Four since the first real run (the owner's choice, ADR-006): one read a
  prompt at about 20 tokens a second on the home server. Fewer slow it in proportion (the spike: half
  a processor halves the speed). The 9B would need about 12 GB.

### Consequences

- Existing guarded workflows keep working during the transition; they are ported to the registry and re-tiered rather than rewritten from scratch.
- `README.md` was rewritten around the new goal; `docs/ROADMAP-V2.md` is the authoritative plan, and the pre-pivot roadmap moved to `docs/legacy/ROADMAP.md`.
- Anyone (human or agent) adding a feature should add a registry entry or a catalog manifest, not a new named systemd unit, a new per-workflow SQLite ledger, or a new paragraph of boundary prose.
- **Addendum (2026-10-05, sweep 1): a session answers only to the address it was signed in from.**
  The `__Host-` prefix pins the session cookie to this host, but a cookie has no port: the browser
  sends it to every app the owner opens on another port of the server (Home links them by this very
  host), and the sweep proved an app's container could replay it and get the owner's account and a
  CSRF token back. A session already recorded the client address it was issued to - the tailnet peer
  Tailscale Serve vouches for, otherwise the socket - and now it is honoured only from that address,
  worked out by the same descriptor at both ends (IPv4-mapped, zoned and long IPv6 forms compare as
  the address they are; every loopback form is one). Presented from anywhere else it is ended, not
  merely refused, audited as `session.address-changed` with both addresses, and the browser is told
  "You were signed out because this sign-in came from a different network address." A browser
  remembered for Tailscale sign-in is bound the same way: its cookie from another address asks for
  the password again. **The trade, accepted:** a phone or laptop that changes networks (Wi-Fi to
  mobile data, another Wi-Fi, a new IPv6 privacy address, or IPv4 and IPv6 in turn to a name that has
  both) signs in again; over the tailnet a device keeps its address, so there it rarely happens.
  Devices remembered before this ask for the password once. **What an address cannot separate:** anything on this server that reaches BoxPilot over
  loopback - an app on the host's network - looks like a browser on the server itself and can write
  the headers Serve writes, as `server/identity.mjs` already says of loopback. Apps on Docker's
  bridge networks, nearly all of the catalog, cannot.

## ADR-002: Flows compose registered operations; a chain answers for its riskiest step

**Status: accepted (v1.33.0). Scope deliberately v1: manual runs only; triggers and standing consent are M13.5 and get their own decision.**

### Context

BoxPilot already has 146 registered operations with typed parameters, a job machine that stages,
approves, applies, verifies and records, and a scheduler that runs low and medium operations
unattended under their creator's stored authority. What it lacks is everything between one
operation and the next: run these three in order, stop if one fails. Risk tiers answer what a
single operation may do and say nothing about a chain, and five low-risk steps can compose into
an effect no single step has.

### Decision

- A flow is an ordered list of registered operations with fixed parameters, stored like schedules
  are stored. It contains nothing that is not already a registry entry.
- Each step runs as an ordinary job: created, approved, executed and recorded exactly as if the
  owner had pressed the buttons in order. The audit trail shows the steps, not a blur.
- A flow answers for its riskiest step: its displayed risk is the highest tier it contains.
- High-risk operations cannot be put in a flow at all, the same line the scheduler draws. Not
  "high needs approval mid-flow": a chain that stops to ask defeats the point, and one that does
  not is an unattended high operation.
- A flow runs under the authority of the signed-in person who starts it, and only an operator or
  owner may start one. Always-ask approval mode blocks flow runs the same way it blocks
  scheduled runs, and for the same reason: it is a standing instruction to be asked every time.
- A step that fails stops the flow. What ran stays run, each step's job record says what
  happened, and nothing attempts an automatic unwind: a half-done flow the owner can read beats
  a rollback that guesses.

### Consequences

- No new branch in the approval chain, no new execution path: flows drive `createOperationJob`
  and `approveAndStart`, the same doors the scheduler uses. The `flows` table is feature-level
  storage like `schedules`, not the per-workflow tables ADR-001 retired.
- **Addendum (v1.34.0): the clock is admitted.** A cadence on a flow is not a new consent
  question; it is the contract schedules have carried since M6.1, extended to a chain that already
  obeys the scheduler's own limits. The creator consents by writing the cadence, the consent is
  visible on the Automations page, disabling the flow revokes it, a creator who loses the operator
  role stops being obeyed, and always-ask approval mode blocks scheduled flows exactly as it
  blocks schedules. What stays deferred is any trigger a third party can fire.
- **Addendum (v1.45.0): one flow finishing is admitted as a trigger for another.** "Run B after
  A completes" raises no new consent question, because every element is already inside the fence:
  the triggering fact is recorded by BoxPilot itself (a flow run completing), not supplied by any
  third party; the consent is the creator of B writing the link, exactly as a cadence is written;
  the link is visible on B's row and disabling B revokes it; B runs under B's creator's stored
  authority with the same refusals as a scheduled run (role lost, always-ask mode, already
  running), and a refusal is recorded and notified. Only completion triggers, not failure: a
  failed A already stops and tells; chaining repairs onto failure is a different consent shape.
  Cycles are refused at save time. Everything third-party stays deferred as below.
- **Addendum (v1.50.0): the webhook is admitted, as delegated consent with a fence.** The deferred
  question was: who approved the run a trigger fires at 3am? Answer: the flow's creator did, by
  minting a token for exactly that flow. The token is the creator's own authority, delegated for
  one action ("run this flow"), the way an API key is; minting it is the consent, the armed state
  is visible on the flow's row, and regenerating or removing the token (or disabling the flow)
  revokes it. What keeps this consent simple is the fence: the caller chooses only WHEN, never
  WHAT. No parameter from the request reaches any step, so a webhook cannot make a flow do
  anything its creator did not already write down. The token is shown once and only its hash is
  stored (a hash is not a secret); presentation is compared in constant time; a wrong token is
  indistinguishable from a missing flow; fires are rate-limited per flow and audited with their
  source; the run itself goes through the same door as a scheduled one, with the same refusals
  (creator demoted, always-ask mode, already running), recorded and notified the same way.
  Health alerts and device events as triggers remain future work, but they now have a template.
- **Addendum (unreleased, M26.5): one health condition is admitted as a trigger, a managed drive
  going dead or read-only.** The webhook's template holds. The fact is BoxPilot's own: the health
  round's finding about /mnt/<name>, not anything a third party supplies. The consent is arming:
  whoever clicks creates a flow for exactly that drive, and its one step (reconnect it) is written
  at that moment. The trigger chooses only WHEN; nothing from the finding reaches the step, which is
  why arming is per drive rather than one switch for every drive, since a global switch would need
  the finding to name the drive to the step. The armed state shows on the drive's row, on its Repair
  notice and on Automations; disarming, pausing or removing the flow revokes it. The run goes
  through the same door as a scheduled one, under the creator's stored authority with the same
  refusals, each step an ordinary job. What an event needs and a clock never did is a bound on how
  often it fires, so this trigger carries its own: a cooldown between runs, a cap per day, a hold
  after any run that failed or was interrupted until a person has reconnected the drive, and no run
  while the drive is being checked or after a check found errors. Each outcome goes through the
  health-alert ledger once. Other health conditions and device events remain future work, and each
  needs its bounds argued as well as its consent.

## ADR-003: a read that sees past the caller's own permissions needs an operator

**Status:** accepted (v1.107.0).

Risk tiers (ADR-001) decide what it takes to *change* the machine. They say nothing about reading,
and the assumption that reading is free is where this went wrong: five read-only operations were
gated by role and fifty were not, with no principle separating them. `storage.folders` had required
an operator since it shipped, with the reasoning written in its own comment. `app.backup.files` --
which lists every filename inside an application's backup, config and data alike -- did not.
`compose.project.logs` did not, while `app.logs` and `logs.read` next to it did. And
`app.data.usage` shipped in v1.105.0 with no gate at all.

The rule, applied to all of them:

> A read-only operation needs `minimumRole: "operator"` when it runs in the root helper **and**
> returns something the caller could not have read themselves -- a directory listing, the contents
> of an archive, a log, the size of somebody else's data.

Everything else stays open to a viewer, which is most of it, and deliberately: a viewer is a
person who is allowed to look at the server. `app.config.inspect` stays open on exactly this
basis -- it masks every value the manifest marks secret, and revealing them is a separate
operation with its own gate.

Two things fall out of it. The refusal must name what was refused; it used to say "not read raw
system logs" whatever had been asked for, which is baffling when what you asked for was a backup's
contents. And these reads are also the slowest ones -- inflating an archive, walking a folder tree,
minutes rather than milliseconds -- against a helper that serves reads eight at a time. Leaving one
open to anyone signed in is a way to stop the product reading anything at all, so the gate is a
throughput protection as much as a disclosure one.

`server/routes/authorization.test.mjs` holds the four together, because shipping one without the
gate is precisely what happened.

**Addendum (v1.108.0): a second pass over every read-only operation found five more.**
`system.update.status` returned up to eighty raw journal lines while every other journal read was
operator-gated; `users.inspect` read every account's `~/.ssh/authorized_keys` and `sshd -T`;
`samba.inspect` sized each share's 0770 recycle bin; `dns.blocker.clients` returned which device
asked for what; `host.snapshot.discover` walked every mounted filesystem on a two-minute budget. All
five are operator now, and the test holds nine. The lesson of the first four had been applied to
the four, not to the rule: the audit that should have followed writing the rule down came a release
late.

**Addendum (2026-09-07): raw configuration and remaining private inventories.** The configuration
inspector's raw Compose text could contain credentials from a manual edit, and an undeclared `.env`
entry could be a secret removed from the current manifest. Masked environment settings remain
viewer-readable; unknown entries are now masked. Raw Compose is a separate `app.compose.inspect`
read requiring an elevated owner session and an audit event, like secret revelation. Compose edits
use temporary secret parameters so inline credentials are not persisted in job metadata. Password
fields remain secret even if their manifest mistakenly says `secret: false`.

`app.backups.inspect`, `host.snapshot.inspect` and `host.snapshot.sources` enumerate private backup
directories; `app.models.inspect` returns an application's model names and data sizes through root
Docker access. These now require an operator. Aggregate backup counts and declared public app
settings remain available to viewers. HTTP tests cover both run and inspect routes.

**Addendum (2026-09-28, unreleased): composite routes answer to the same rule.** A route that
assembles its answer from several sources - the Overview, the catalog, Repair, the evidence lists,
the support bundle - never asks an operation's question, so it asks it on the operation's behalf
(M29.4). An operator read is not run for a viewer through such a route, or the fields it is gated
for are removed: Repair leaves File sharing and USB history to an operator and names them as not
checked, and the Storage page's per-app data sizes and each share's recycle-bin size and owner are
left out. A summary - whether shares are served, the day a drive was last written - stays open.
Another account's work is the owner's to see: anyone else gets their own jobs' traces, and the
records jobs left behind name no other account. `server/routes/access.mjs` holds both rules and
the role policy; `server/routes/route-matrix.test.mjs` fails on any route without an entry.

**Addendum (2026-09-28): banned addresses stay visible to everyone.** The M29.4 audit flagged
`fail2ban.inspect` as a direct read open to viewers that reads root-only state. The owner decided
that every account should see which addresses are banned, so it stays open to all roles as an
explicit exception to this rule. `firewall.inspect` was not changed either; gating it needs the
owner's say.

## ADR-004: one interface, Home and Ops

### Context

About fifteen top-level pages each act as a dashboard; panels open with paragraphs before the
status; risk tiers appear only once a dialog opens. The owner reviewed ten directions
(`docs/design-directions/04-eight-directions.html`, `docs/HANDOFF-UI-REDESIGN.md`) and liked two:
the Launcher and the Command Center.

### Decision

One design system with two views of the same data, switched in the top bar:

- **Home** is the Launcher: apps as tiles with live health, what needs the owner, and the admin
  areas in a dock. It answers "is everything OK?" on one screen, at a comfortable density.
- **Ops** is the Command Center: a metric strip, what needs the owner by tier, containers, the
  job queue and a backup matrix, at a compact density.

Both work in light and dark, follow the device's setting by default, and can be overridden. Every
action button carries its risk tier before it is clicked. Current pages stay reachable as
"Classic" until each area's replacement is done (M33).

### Consequences

Colors and type move into tokens with light and dark values; components gain a density. A page
is not replaced until its new version shows the same facts. The command bar is where the local
assistant (M34) is asked; the phone layout and recipes stay with M25 and M22.

**Addendum (2026-09-29, unreleased, M33.7): the look.** v1.137.0 gave Home and Ops the study's
layouts in the old skin, and the owner found that "the bones look the same". The two views now
wear the study's own look, and every Classic page shares its type and surfaces:

- **Type.** Figtree for the interface, IBM Plex Sans Condensed for Ops, JetBrains Mono for every
  number, id and path in Ops (and for code everywhere). All three are OFL-1.1, self-hosted from the
  `@fontsource` packages (Latin and Latin Extended, upright; Figtree and JetBrains Mono variable,
  Plex at 400 and 600), bundled into `dist/assets` and served by BoxPilot itself under
  `font-src 'self'`. No font is fetched from any other origin; the build writes the licences to
  `dist/licenses/`.
- **Home's wallpaper and glass.** Three radial glows (sea teal, a warm sun, deep navy) over a
  two-stop base, drawn once as a fixed layer behind Home only; nothing blurs the page as a whole.
  Panels are frosted glass (a white fill at 9% in dark, 50% in light, a hairline edge, a 20px
  radius, `backdrop-filter: blur(20px) saturate(140%)` on the panels alone), drawn solid where
  `backdrop-filter` is missing or `prefers-reduced-transparency` asks. Dark ink is white; light
  is a daylight wallpaper (pale sky, peach, cream) with dark ink. Buttons are pills that keep the
  tier's marks. Apps are colour squares, one of fifteen deep hues per app (`src/ui/appColor.ts`:
  the known colour for well-known apps, otherwise stable from the id), with a health badge that
  has its own shape. The study's glows were a shade too bright to hold secondary text on glass at
  4.5:1 at their brightest point, so they are deeper; the checker judges every ink at each base
  end bare and under each glow at full strength, on the wallpaper and on glass.
- **Ops' Command Center.** A near-black page (`#0A0D10`), a `#0C1014` bar, `#1C232B` hairlines,
  amber `#FFB547` for what to act on and cyan `#56C8E0` for what is measured, panels
  with small mono capitals and a count, a 56px rail of the dock's areas, and sparklines. Light is
  paper: an off-white page, white panels, dark ink, the amber and cyan darkened to `#9A5B00` and
  `#0B7489` so they read at 4.5:1. The study's greys for secondary text sat under 4.5:1 and are
  lifted to `#8A95A1`.
- **Honest sparklines.** BoxPilot keeps no history of its live figures, so Ops keeps its own while
  it is open: each five-second read joins a sixty-read rolling buffer, and the lines start when the
  page does. The study's 1h/6h/24h/7d control is left out until there is history to choose from.
- **Tokens, not literals.** Home and Ops point the Classic token names at their own on the shell
  (`.app-shell[data-view]`), so every component inside them takes the look without per-component
  colours, and a Classic page's layout is untouched (M33.5 moves them).

**Addendum (2026-09-29, unreleased, M33.8): the console.** The owner, after v1.138.0: "when I go
under Ops and I tap on any icon, it just reverts me back to the old box pilot... I want it gone."
So there are two shells now, not a Classic one beside them:

- **Home is the Launcher; every other page is the console.** The rail (the dock on a phone), the
  compact bar with the page's name after the server's (`homebox / services`), and the Command
  Center's tokens, set as `data-shell="console"` on `<html>` as well as on `.app-shell`, so a
  sheet, the approval dialog, Activity or the command bar opened over a page is drawn like it.
  The old header (an eyebrow, a large title, a paragraph) and the "What you can do" strip are gone.
  The rail is led by Ops, the console's overview.
- **Facts first.** A page opens with its verdict (one status chip), then its facts in mono, then
  its panels. What a page is for sits behind an info toggle in its header; a longer explanation is
  the assistant's (M34), never a paragraph above the facts. Every action still carries its tier.
- **One kit, one sheet per page.** `src/ui` gains the page kit (PageHeader, Panel, the form
  controls, Tabs, KeyValue, Notice, EmptyState, Toolbar, Sheet, CodeBlock, Progress, JobProgress,
  Tag); a page's own layout lives in `src/pages/<area>/<area>.css`, tokens only and scoped to the
  area, so the pages rebuilt in parallel (wave 2) cannot collide. `docs/UI-PAGES.md` is the how-to;
  Services and Logs are the reference pages.
- **A stopgap for the rest.** Until each page is rebuilt, the Classic pages' own classes (panels,
  stat cards, buttons, pills, notices, tables, inputs, modals) are restyled to the console in one
  block of `src/styles.css`, so none of them reads as the old app.
- **The Classic overview is retired.** What it showed that Home and Ops did not (each drive's SMART
  health, the UPS, the key services, the setup checklist) is on Ops, with drive health and the UPS
  as figures on Home; `?view=overview` opens Home.
- **Light amber and green, a shade darker.** Checking the main pairs under the console's tokens
  found a chip's amber or green on its own tint over the paper page at 4.37:1; they are now
  `#935700` and `#147447`.

## ADR-005: agents run in a capped service of their own, read through the web service, and only propose

**Date:** 2026-09-29 · **Status:** Accepted (M37, shipped) · **Amended by:** ADR-013 · **Refines:** ADR-001's "no new named systemd unit" for one long-running service, and M34's local-model rule.

### Context

The owner asked for agents: named, instructed, scheduled or asked, that learn the server, watch
Pi-hole or the backups, write a daily digest and suggest fixes, built in a section of their own. The
owner set four conditions before anything else. Agents must never make the server run hot ("I don't
want to wake up and find this module running at 60% CPU"): the limits must be ones the kernel
enforces, not ones the code promises. Everything must pause, one agent or all of them. Agents may
propose but never act. And the model must be local, served by Unsloth rather than Ollama: the newest
small Qwen that reads text and images, on a CPU-only server (8 cores, 16 threads, about 29 GB).

A model on a CPU is the heaviest thing BoxPilot would ever run. The web process cannot host it (it
must stay responsive and unprivileged), and the root helper must never host anything that reads
untrusted text and decides what to do next.

### Decision

1. **Two processes.** The web process keeps everything about agents - their versioned specs, the run
   queue, budgets, triggers, traces, notes, cards, the learning library - in BoxPilot's own
   database, and runs every tool. The runner (`deploy/boxpilot-agents.service`,
   `server/agents/runner-main.mjs`) runs the model and the agent loop, and nothing else.
2. **Hard caps on a unit of its own.** The runner and the model server it starts share one cgroup
   with `CPUQuota=400%` (four processors, the owner's choice after the first real run - ADR-006; it
   was one, the spike's number), `CPUWeight=idle`, `Nice=19`, `IOSchedulingClass=idle`, `MemoryMax=8G`, no
   swap, `TasksMax=256`, its own user, no capabilities and `IPAddressDeny=any` but loopback. This is
   a long-running service with its own trust level, not a per-operation oneshot unit, which is what
   ADR-001 retired; it is installed with the others and enabled only when the owner turns Agents on.
   `caps.mjs` holds the values the Usage panel shows and a test holds them to the unit; a
   real-systemd test proves the kernel enforces the quota (on a runner with fewer processors than
   the shipped quota, a lowered one) under a model that wants more, and that it idles under 2%.
3. **Unsloth as the runner's child, not a container.** The spike
   (`docs/spikes/2026-09-unsloth-headless.md`) recommends a BoxPilot-built 2 GB image run with
   `docker run --cpus 1.0`. BoxPilot takes its flags, caps and security findings and not its
   packaging: a container would sit outside the runner's cgroup, so the caps would be two sets to keep
   equal; starting and stopping it would need Docker, which is root, from an unprivileged runner; and
   it would run when nothing needs it. As the runner's child, `unsloth run` is started when a run
   needs a model and stopped when idle with no privilege at all, under the one cgroup the kernel
   caps, and idle is then no process. It is installed by Unsloth's own installer (GGUF-only), as the
   runner's user, into the runner's state; root never runs or writes anything there.
   It runs as the spike found it must: `--api-only --disable-tools` (Studio's server-side Python,
   shell and web search are otherwise on), bound to 127.0.0.1, one thread for each processor in the
   quota (four), `--context-length 8192`
   and `-c 8192` (Unsloth's idle reload forgets the first and would relaunch at 262,144 tokens),
   `--ctx-checkpoints 4`, `UNSLOTH_MODEL_IDLE_TTL=900`, offline, the public-port check off, and
   Studio's admin password set to a secret the runner keeps rather than one Studio prints. Its key
   is read once per start and sent on every request, and every request names the model. Installing
   Unsloth, the downloads, starting the unit and switching models are registered operations,
   approved at their tiers.
   **Licence:** `unsloth run` starts Unsloth Studio's backend, which is AGPL-3.0 (llama.cpp, which
   does the inference, is MIT). BoxPilot talks to it only over HTTP, as a separate, unmodified
   process installed from Unsloth's own installer on the owner's server; BoxPilot ships none of its
   code. That reading should be confirmed before M37 ships; it is not legal advice.
4. **A scoped identity, not a session.** The runner reaches the web service on
   `/api/v1/agent-runner/*` with one key, handed to it at each start from a file only the web
   service and root can read (by systemd's `LoadCredential` until M62, which read it as root through
   any link; now by `scripts/boxpilot-agents-token.mjs`, reading it as the web service's account),
   accepted only from loopback and never through a proxy.
   The key opens nothing else; every other route asks for a session. On its own routes the runner
   can take work, report steps, ask for a read-only tool by name on a run whose lease it holds, and
   finish. It never talks to the root helper.
5. **Tools read as a person.** A run reads as the person who asked, or for a schedule or an event as
   the person who made the agent; the tools apply the rules the pages apply (jobs, alerts, ADR-003's
   operator reads). Tool output is data: redacted, neutralised, boxed as untrusted, and flagged when
   it reads like an instruction.
6. **Propose, never act.** The only way an agent affects the server is a card: registered operations
   checked against the registry and the person (`assistant/plan.mjs`), each staged and approved by a
   person through the ordinary job path at its own tier. Notes and notices are the only other writes.
7. **One OpenAI-compatible client.** The agents and the assistant share
   `assistant/model-client.mjs` under M34's local-only rules (loopback only for agents); Ollama's own
   API stays as a legacy provider for assistant settings saved before this.
8. **Bounded everywhere.** One run at a time for the server, one question at a time per person,
   budgets a day, limits a run, a bounded queue that drops unattended work, rate limits, timeouts,
   quiet hours for heavy work, a self-throttle when the server is busy; an interrupted run is marked,
   never retried.
9. **A small engine of its own, not a framework.** BoxPilot does not embed LangChain, CrewAI,
   AutoGen or the like; the agent engine is a few thousand lines of its own (`server/agents/`), with
   the pieces those frameworks offer built to BoxPilot's rules:
   - *Footprint.* The web process runs on Node with four dependencies. A framework brings a Python
     runtime or hundreds of packages, its own HTTP clients and its own threads, all outside the
     runner's cgroup and so outside the caps the owner asked for first.
   - *Caps.* Everything an agent does happens either inside `boxpilot-agents.service` (the model,
     embeddings) or as a bounded read in the web process (tools, memory search). A framework decides
     for itself when to call a model and how often, which is exactly what the caps and budgets exist
     to decide.
   - *Local only.* Frameworks default to cloud models, cloud vector stores and tracing services, and
     some send telemetry unless told not to. Here the model is on loopback, the vector store is
     SQLite, web search is the owner's SearXNG or nothing, and nothing leaves the machine unless the
     owner approves an operation that says it will.
   - *The approval model.* In a framework an agent's tool runs when the model calls it. Here a tool
     only reads, and every change is a card of registered operations a person approves at each step's
     tier. Retrofitting that onto a framework means taking out most of what it is for.
   - *Reviewable and portable.* Every step is in the trace, every rule has a test, and an agent is a
     JSON definition that can be read, kept, and brought to another BoxPilot (export and import go
     through the same gate as the Builder).
   What the owner asked a builder and an orchestrator to have is built in that shape: intent, plan,
   act with a structured understanding; short- and long-term memory with hybrid search; a typed tool
   registry with exact tools, opt-in web search and connectors; escalation instead of action; and a
   supervisor that hands subtasks to specialists on the one queue (ROADMAP-V2, M37.7).

### Consequences

- Idle costs nothing measurable: a long poll every half minute and, after the owner's idle time,
  no model server at all. While Studio is up but unused it costs about 0.5% of one processor.
- A model that is missing, slow or broken degrades an answer to the tools' facts instead of failing.
- The web process runs every tool, so a tool's cost lands there; tools are cheap reads, bounded in
  number and size per run, and one run goes at a time.
- The spike's measurements set the first defaults (one processor, one thread, 8,192 tokens of
  context, the 4B model at about 4 tokens a second): slow for chat, fine for digests, triage and
  routing. They are settings of the runtime, not of the architecture, and the home server's own
  numbers moved them: four processors and four threads since the first real run (ADR-006).
- Agent tables are a product area's records, like flows and schedules, not an operation's ledger;
  every change to the host still goes through the registry.

## ADR-006: agents' prompts are built for the model server's cache, and a call's time is measured

**Date:** 2026-09-29 · **Status:** Accepted (M37, shipped) · **Refines:** ADR-005's caps and its runner.

### Context

The first run on the owner's server (Ryzen 7 7800X3D, one thread under `CPUQuota=100%`) asked the
Server Keeper for the most important issue to focus on. Qwen 3.5 4B read its prompt at about 20
tokens a second and wrote at about 4. The plan took 110 s; the next call, carrying all 22 tools'
schemas behind a changed start, was cut off by the fixed 300 s per-call limit before it had read its
prompt; the run ended degraded after 416 s, and its fallback searched BoxPilot's own roadmap.

### Decision

1. **Four processors, four threads, 15 minutes.** The owner raised the runner's quota to 400% and the
   model's threads to four (a quarter of the 16-thread server at most, only while a run goes;
   everything else in ADR-005's caps stays), and the default longest run to 15 minutes, with a day's
   model time defaulting to two such runs (an hour for the Server Keeper, whose half hour ran out
   after three questions on a small machine). Agents saved with the old 10-minute default were moved
   to it once, as a version BoxPilot made and said so.
2. **Prompts that only grow.** llama-server reuses the longest common start of the last prompt it
   read, and Qwen's template puts the tools first. So the planner is a small conversation of its own
   whose system message is the same for every run of an agent; and the calls that act are one
   conversation that only grows at its end, carrying the same tools in the same order every time (a
   forced last answer and a JSON rewrite too: `tool_choice: "none"` keeps the tools in the prompt),
   with nothing inserted before the end. A call after the first to act reads only what it added.
3. **Only the tools the plan names**, plus the always-on ones (memory, propose, tell, hand off), at
   most ten, instead of every tool the agent may use.
4. **A call's time comes from measured speed.** llama-server's timings (Unsloth passes them on), or
   the runner's own clock, give this server's reading and writing speed; a call is started only when
   it can read its prompt and write an answer in what the run and the day's model time have left,
   and the trace says so when it cannot. There is no fixed per-call limit: a call may use what the
   run has left. The speed is kept and shown on the Usage tab.
5. **A call given up on is stopped**: the connection is closed (llama-server checks between batches,
   now of 512 tokens), and Unsloth is asked to cancel it by the `cancel_id` it carried.

### Consequences

- Unsloth drops `cache_prompt` and `id_slot`; llama-server caches prompts by default and there is one
  slot, so reuse depends on the bytes staying the same, which the tests hold (`runner.test.mjs`, with
  a stand-in model that renders Qwen's template and keeps one slot's cache, checkpoints and all).
- The planner's prompt and the first call to act do not share a start (the tools differ): that is
  paid once a run. A later run of the same agent with the same tools reuses both, from llama-server's
  prompt cache (`--cache-ram 1024`, which also keeps it inside the memory cap).
- `test/agents-bench.mjs` replays the owner's question at the measured speed in CI;
  `.github/workflows/agents-bench.yml` runs it on the real model.

## ADR-007: Zulip is the agents' team chat, reached through Tailscale, set up by its own owner

**Date:** 2026-09-29 · **Status:** Accepted (M38, shipped) · **Builds on:** ADR-001 (the catalog), ADR-005 (agents propose, never act).

### Context

The owner asked for a chat where agents report: "Install Zulip... Setup the rooms for the agents so
all future agents know they can report their findings, detail logs, knowledge, a channel for
dumping images, documents, files for training." Three were weighed, all self-hosted and two
already in the catalog: Mattermost, Matrix (Tuwunel with Element) and Zulip. The owner chose Zulip,
for three reasons of their own: it is fully open source (Apache-2.0), it puts no cap on history, and
its channel-and-topic model fits agents - one channel per kind of output, one topic per agent. A
Matrix room has no topics, and end-to-end encryption makes a bot that reads files and posts traces
harder to run. The server is private (Tailscale; the owner and an IT helper), so nothing about this
may open a port to the internet or send data out without the owner saying so.

### Decision

1. **A catalog app, not a service of BoxPilot's.** `catalog/zulip.yaml` runs the image docker-zulip
   ships (`ghcr.io/zulip/zulip-server`, Zulip Server 12.3) with its PostgreSQL, memcached, RabbitMQ
   and Redis as sidecars, every image pinned (docker-zulip's PostgreSQL by digest, since it is only
   published as "14"), every internal secret generated and passed by reference from the app's
   `.env`. Its database and `/data` are in app backups; the cache, queue and Redis are not. Zulip's
   own nightly dump is off, because it never deletes one and BoxPilot's backup already covers it.
2. **Tailnet only by default, at the Serve address.** A manifest may now say `defaultExposure:
   tailnet`: installed without a choice, its web port binds 127.0.0.1 (never every address, #323)
   and the install publishes it with Tailscale Serve, which gives a valid `*.ts.net` certificate —
   what Zulip's phone apps need. Zulip must know that address (`EXTERNAL_HOST`), so env values may
   name `${TAILNET_HOST}`, this server's tailnet machine name, filled in at every deploy; an app
   that needs it is not deployed without one. Serve's requests arrive through Docker's gateway,
   which Zulip is told to trust for the forwarded HTTPS headers (`TRUST_GATEWAY_IP`).
3. **BoxPilot creates no account with a password.** The first organization and its owner come
   from Zulip's own single-use link (`manage.py generate_realm_creation_link`, run as the zulip user
   inside the container), behind "Create your organization" on the app's sheet: a medium-risk,
   owner-only operation. The link is a registry `oneTimeFields` result: the job never stores it,
   the person who ran it is handed it once, and asking again gets nothing. It is refused once an
   organization exists. Zulip lets that link skip email confirmation, so no mail server is needed
   to start.
4. **Email and push are the owner's to turn on.** Without SMTP Zulip sends nothing, and the sheet
   says so; the SMTP settings are optional values. Mobile push goes through Zulip's own push
   service (free up to 10 users), which means accepting its terms and sending data out: a setting
   that is off, with the exact steps, and BoxPilot never registers.
5. **Agents reach Zulip as a bot the owner's organization owns, made by Zulip itself.** Connecting
   (owner-only, medium) runs one fixed script through `manage.py shell` as the zulip user: it makes
   a generic bot with Zulip's own `do_create_user`, owned by the organization's owner (so Zulip's
   audit log shows the owner made it), creates the four private channels and subscribes the owner
   and the bot, and is safe to run again. Chosen over a key the owner pastes: the key never passes
   through a browser or the web process, the owner makes nothing by hand, and running it again
   repairs what is missing. The key goes straight into the root-owned credential store (M13.7) and
   is read only inside the root tasks that post and read; it is never shown or logged.
6. **The runtime posts, the model does not.** Findings, traces and notes are posted from a run's
   outcome, redacted as the runner redacts, bounded in number and size, and every card links back
   to BoxPilot, where approvals happen; nothing is approved in chat. Files in `#agent-files` come in
   by polling Zulip's message history with the bot's key (no inbound exposure), under the
   connectors' limits, as data, never instructions.

### Consequences

- Zulip costs about 2.6 GB of memory with its sidecars, measured on a GitHub runner by
  `zulip-host.yml` a minute after it came up (Zulip 2.4 GB, RabbitMQ 150 MB, PostgreSQL 60 MB,
  Redis and memcached 17 MB; threaded queue workers already save about 1.5 GB over Zulip's
  default for a server this size), and 3.5 GB of disk for its images, before the database and
  uploads. Its first start builds the database: about two and a half minutes there.
- Anything BoxPilot does inside Zulip is a management command in its container, so a Zulip
  release that renames one breaks it loudly; the image is pinned and moves only with the catalog.
- A second organization is Zulip's business, from its own settings; BoxPilot refuses to make a
  creation link once one exists.
- Posting and reading each start a root task (`boxpilot-run@`), because only a root task may read
  the key: a batch of posts after a run and on the minute's tick while any wait, one read of
  #agent-files every three minutes, and none of either while Agents are off or paused.
- Two-way chat - asking an agent from a DM or an @mention - needs each Zulip user mapped to a
  BoxPilot account and runs as that person; it is specified as M38.3 and not built yet.

**Update, 2026-09-29 (M40.5):** two-way chat is built within this decision, not beside it. Still no
inbound exposure: a third root task, `agents.zulip.events` (read-only, owner), reads the bot's own
event queue without waiting (`dont_block`), once a minute while Agents are on and two-way chat is,
narrowed to direct messages and mentions; an expired queue is registered again and the last 15
minutes read back from history. A question runs as the BoxPilot account the owner mapped its sender
to, exactly as that person's Ask in the Test tab (tools, reads, rate limit); anyone unmapped is
refused once an hour. Point 6 holds: the model's words are posted through the same redaction and
code-wrapping as findings, and a card is a link to BoxPilot, where it is decided.

## ADR-008: the router is the house's DNS and asks this server first; a heartbeat elsewhere says when it is down

**Date:** 2026-09-29 · **Status:** Accepted (M39.2, M39.3, shipped) · **Builds on:** ADR-001 (the
router stays the owner's: BoxPilot reads and verifies, it does not sign in to change it).

### Context

On 2026-09-29 the owner's server lost power and stayed off for three hours and thirty-seven
minutes. Pi-hole ran on it (host network, port 53) and was the only DNS server the router handed
out, so every device in the house lost its name lookups at once. The owner found out because "the
network" broke, and got a PC working again by typing a public resolver into it by hand. Nothing
told them the server was down, because their notifier, ntfy, ran on the same server.

The router runs GL.iNet's firmware 4.x: OpenWrt underneath, dnsmasq as its resolver, and AdGuard
Home built in. Nothing else on the network is an always-on machine that could run a second DNS
server. Research (GL.iNet's 4.x
docs and forum, the dnsmasq manual, OpenWrt's DHCP and LuCI sources, AdGuard Home's configuration
reference, Tailscale's KB, healthchecks.io's and Uptime Kuma's docs and source) settled the rest.

### Decision: DNS that survives the server being off (M39.2)

Three shapes were weighed.

- **(a) A second DNS server handed out by DHCP.** Devices use either server whenever they like
  (Windows, macOS, iOS and Android all rotate or race), so with a public second they skip the
  blocking some of the time, and BoxPilot's local names for the apps resolve only some of the time.
  With the router's own AdGuard Home as the second, two blocklists drift apart. Kept as the "any
  router" last resort, and the check says "skips the blocking" when it sees it.
- **(b) A second Pi-hole kept in sync** (Pi-hole v6's `GET`/`POST /api/teleporter` with `import`
  choosing config and gravity tables; nebula-sync does it on a schedule). The best answer for
  blocking, and it needs a second always-on Linux machine, which this house does not have (the
  router cannot run Pi-hole). Not built; the sync operation waits for a second box.
- **(c) The router is the one DNS server devices are given, and it asks Pi-hole first, falling back
  to a public resolver only when Pi-hole does not answer.** Chosen. While the server is up every
  lookup goes through Pi-hole, so blocking and local names hold; while it is down the router still
  resolves, and its cache softens the switch. One place to look when something is wrong.

(c) against GL.iNet's current firmware:

1. **NETWORK, LAN, DHCP Server, Advanced** has *DNS Server 1* and *DNS Server 2*: DHCP option 6. Empty,
   devices are given the router. This is where the server's address was, and why nothing else was
   asked.
2. **NETWORK, DNS, Manual DNS** takes *DNS Server 1* and *DNS Server 2*: the router's own upstreams.
3. GL.iNet does not document an order between them, and dnsmasq by default prefers whichever
   answers fastest, re-trying all of them every 50 queries or 20 seconds: a public second server
   would take a share of the lookups past Pi-hole. `uci set dhcp.@dnsmasq[0].strictorder='1'` (one
   SSH command; LuCI's *Strict order* on OpenWrt) keeps Pi-hole first. dnsmasq then fails over on the
   device's retry (a second on Windows and Apple devices, up to five with glibc), or by itself with
   `fast-dns-retry` on dnsmasq 2.88 or later. A slower first lookup during an outage is the price.
4. *Override DNS Settings for All Clients* must be off: it would send Pi-hole's own upstream queries
   back to the router, and round again. *DNS Rebinding Attack Protection* drops private answers, so
   it is off when BoxPilot's app names are used, and those names move from `.lan`, which the router
   answers itself and never passes on, to `.home.arpa`.
5. The router's AdGuard Home can do the same (*Upstream DNS servers*: Pi-hole only; *Fallback DNS
   servers*: a public one, "used when upstream DNS servers are not responding"; *Handle Client
   Requests* off). GL.iNet's wiring of AdGuard Home is not in its official docs, so it is the
   alternative in the steps, not the main path.

Because the firmware does not promise its behaviour and BoxPilot does not sign in to the router for
this (the existing router connection is neither used nor extended), the design is **guidance plus
verification**, and the verification is what BoxPilot owns:

- **What the router hands out** is read from this server's own DHCP lease (`networkctl status --json`,
  networkd's lease file, NetworkManager's options, dhclient's lease): the router gives every device
  the same options. A server with a hand-set address, like the owner's, has no lease, and its own DNS
  setting says nothing about the devices. Then Pi-hole's own query database is asked who asks it
  (`dns.blocker.askers`: `pihole-FTL sqlite3 -readonly` on `/etc/pihole/pihole-FTL.db` inside its
  container, as the catalog already runs it for gravity; no admin password). Three or more devices on
  the LAN asking it directly in the last hour (the last day if the hour was quiet) means the router
  hands this server out to them; only the router (and this server) asking means the router passes
  lookups on, and it is judged as below. Only counts leave the helper, never a device's address or a
  domain. Anything else, or a log that cannot be read (Pi-hole not BoxPilot's, not running, behind
  Docker's bridge, a privacy level that hides clients), is "not known", never a guess. A DHCPINFORM
  or DISCOVER probe was weighed and left out: it needs a raw socket or port 68 beside networkd,
  `udhcpc` is not on every Ubuntu 24.04 and 26.04 server, and routers answer INFORM unevenly.
- **Every server on that list that is not this one is asked directly**, as a device asks when this
  server is off, with node's resolver and explicit servers (no `dig`, `ping` or `tcpdump`).
- **Whether the router passes lookups here** is a canary: a made-up name asked of the router, looked
  for in Pi-hole's query log, beside one asked of Pi-hole directly to prove the log is written.
- **Whether the router falls back** can only be seen by taking Pi-hole away: the rehearsal
  (`dns.fallback.rehearse`, medium) stops the DNS app for about half a minute behind a transient
  systemd timer that starts it again in three minutes whatever happens, asks the router three names
  no cache holds, starts the app, and waits until it answers on the LAN. Its verdict stands ninety
  days.
- **The finding** "If <server> goes down, every device on your network loses the internet" is raised
  only on evidence: a lease naming nothing but this server, devices asking Pi-hole directly on a
  server with no lease, a failed rehearsal, or second servers that do not answer. A router passing lookups here that nobody has rehearsed is "not known yet"
  (info), with the rehearsal as its fix. It shows on Network (a notice, the strip, the panel with
  the steps) and on Home and Ops through Repair's scan.
- **After a boot that followed an unclean end** (feat/repair-dns-power's detection, asked by its
  function `previousBootEndedUncleanly()` when it has one, otherwise read from the outage it records),
  Pi-hole is asked on the LAN address and the host through NSS (`getent`), and both lines go on the
  outage's record.

### Decision: knowing the server is down, from outside it (M39.3)

- **(a) An outbound heartbeat to a dead man's switch the owner chooses.** Chosen. healthchecks.io's
  free plan (20 checks, ntfy, Pushover, Telegram and others as alerts), or Healthchecks or an Uptime
  Kuma push monitor on another machine. Private: one bare `GET`, no body, no header of BoxPilot's, no
  hostname or status; the switch learns the time and the address it came from, as a web server does
  from any request (healthchecks.io keeps the address and user agent with each ping). Off until the
  owner turns it on, and owner-only, because it reaches a third party.
- **(b) Tailscale's own notifications.** Not possible: webhooks are on every plan, but their events
  (node created, approved, key expiring, policy updated and the like) include no "device offline",
  and there is no other offline alert. Tailscale's `LastSeen` for each device is already on
  Network, Tailnet.
- **(c) A cron script on the router** pinging the server and posting to ntfy.sh. Works, and needs no
  account, but it is a script on a device BoxPilot cannot see or test, alerts on every run while the
  server is down unless it keeps state, and makes an ntfy.sh topic the password. Documented in
  `docs/NETWORK.md` as an option, not built.

The pinging is a **systemd timer** (`deploy/boxpilot-heartbeat.timer`, a oneshot service running
`scripts/boxpilot-heartbeat.mjs`), not BoxPilot's scheduler: pings then mean "the server is up" through
BoxPilot restarts and upgrades, no job record is written every five minutes, and a tick costs one
short node process. The address is a credential (whoever has it can send heartbeats) in the
root-only credential store under `heartbeat-url`; the unit runs as root with no capabilities at
all, which is enough to read a file root owns; its status file holds no address. The interval is a
drop-in (`boxpilot-heartbeat.timer.d/interval.conf`, five minutes unless changed); one try per
tick, ten seconds at most, never retried in a loop.

### Addendum, 2026-12-24: the heartbeat also stops when BoxPilot itself stays down

As decided above, a ping meant "the server is up" whatever BoxPilot did. The 2026-12-24 review found
what that leaves out: scheduled backups, the update window, health alerts and the overdue-schedule
check are all loops in the web service, so when it has crashed and stays down nothing runs, nothing is pushed, and the dead man's
switch stays quiet too. That is the 2026-09-29 failure again one layer down: the thing that tells the
owner is the thing that is broken.

So each tick now asks the web service's health check on this machine first (`/api/v1/health`, on the
port and address in `/etc/boxpilot/boxpilot.env`, which it always listens on whether or not the LAN
certificate's port or Tailscale Serve's socket is in use too), five seconds at most. The ping is
still a timer's, not BoxPilot's, and what it carries is unchanged.

- **One tick with no answer still pings.** A restart or an upgrade must not trip the owner's alarm,
  which is why the heartbeat was a timer in the first place.
- **From the second tick in a row the ping is withheld** until the health check answers again, so
  the switch alerts as it would for a server that is off. The count of misses is kept in the unit's
  status file (`/var/lib/boxpilot-heartbeat/last.json`), since each tick is a new process, with
  what the last tick did; Settings shows "withheld" and why.
- **Not covered: a BoxPilot that starts, answers for a few seconds and dies again.** Any tick that
  finds it answering counts as up and resets the count, so a restart loop of that kind is caught
  only when two ticks in a row happen to miss. The health check would have to say how long the
  service has been up for the heartbeat to tell.
- **The owner can turn this part off** ("Also report when BoxPilot itself is down" in Settings,
  `watchBoxPilot` on `heartbeat.set`). It is on by default wherever the heartbeat is on, including
  servers that turned the heartbeat on before this. The choice is one small root-only file beside
  the credential store (`/var/lib/boxpilot-managed/heartbeat.json`), which the helper writes and the
  heartbeat's unit can read.
- **A check that could not be made is not a miss.** If the env file is there and cannot be read,
  the port is not known and the ping goes out as before.

A BoxPilot that is away for longer than one interval (a long upgrade on a one-minute heartbeat)
can miss two ticks and withhold one ping. That leaves two intervals between pings, which is exactly
the period plus the shortest grace time the panel advises, so a switch set that tightly may alert
once. Not changed here: the units' restart settings. `tests/ubuntu/heartbeat.sh` runs all of this on
real systemd with a stand-in for BoxPilot's port.

### Consequences

- Two new units ship with every install and upgrade and are never enabled by either; only
  `heartbeat.set` enables the timer.
- The router's settings stay the owner's. BoxPilot shows the steps (GL.iNet 4.x, OpenWrt, any router)
  with the addresses filled in, and reads the result; a changed router is seen at the next check.
- The rehearsal takes the house's DNS away for up to a minute if the router has no fallback. It is
  offered only where it can prove something (a router passing lookups here) and says so before
  anyone approves it.
- `tests/ubuntu/dns-fallback.sh` runs the check and the rehearsal against real dnsmasq routers with
  and without a fallback, and the lease reader against the runner's own lease;
  `tests/ubuntu/pihole-askers.sh` runs the catalog's Pi-hole image, asked by eight devices from
  their own addresses, and reads its database as the helper does; `tests/ubuntu/heartbeat.sh` runs
  the units as shipped on real systemd.
- Left for later: syncing a second Pi-hole (b) once there is a second box; reading the router's DNS
  settings over GL.iNet's API through the existing router connection.

## ADR-009: agents get more processors while a person waits, set per run by the root helper

**Date:** 2026-09-29 · **Status:** Accepted (M40.4, shipped) · **Refines:** ADR-005's caps and
ADR-006's four processors.

### Context

On the owner's server (Ryzen 7 7800X3D: 8 cores, 16 processors) Unsloth with Qwen 3.5 4B at four
threads under `CPUQuota=400%` read prompts at 52 tokens a second and wrote at 10; the owner's
question about the drives took 99 s. Asked how many cores to give agents, the owner chose **eight
while a person waits** (a question, the Test tab, a Zulip message) and **four for background work**
(schedules, events, webhooks, learning, indexing, image descriptions, the nightly evaluation). The
standing requirements stay: kernel-enforced caps, idle priority and idle I/O, the memory cap, no
processor at all when idle, everything pausable.

Two facts shape the design. The quota is the unit's (`CPUQuota=` on `boxpilot-agents.service`), and
only root changes a unit; the runner has no privilege and reads untrusted text all day. And
llama-server's `--threads` is fixed when it starts: the spike found threads above the quota spend it
and sit throttled.

### Options weighed

- **(a) One model server at eight threads; only the quota changes per run.** No restarts and the
  prompt cache survives, but background runs put eight threads under a four-processor quota: every
  100 ms period they spend the quota in half the time and all stop together, and llama.cpp's threads
  meet at a barrier for every layer. Measured below as four threads under 200% against two (the same
  ratio on a four-processor runner).
- **(b) A thread for each processor the run was given, and the quota set per run.** Chosen. A change
  of class restarts the model server (the owner measured about 5 s, and llama-server's prompt cache
  goes with it); runs of the same class keep it. A background run can never use more than its four
  threads, so even a quota left raised would not let it run hot.
- **(c) Two model servers, one at each thread count.** Twice the model in memory (2.6 GB each, plus
  the page cache) inside the 8 GB cap, and two loads. Rejected.
- **(d) Delegate the cgroup to the runner** (`Delegate=cpu`, the model server in a child cgroup whose
  `cpu.max` the runner sets itself within an 800% unit). No root per run, but the unit's quota becomes
  the burst, and the background limit a promise kept by the unprivileged process that reads model
  output; it also means the runner moving itself into a leaf cgroup, against
  `ProtectControlGroups=true`. Rejected.
- **(e) Pin CPUs instead** (`AllowedCPUs=`). Still root per run, and eight threads time-sliced on four
  pinned processors is worse for llama.cpp's barriers than a quota. Rejected.

### Decision

1. **The shipped unit holds the background quota** (`CPUQuota=400%`, unchanged; `caps.test.mjs`
   holds it). The owner's two numbers live in the Agents settings (`cores: { waiting, background }`,
   saved with the owner's password on the Usage tab), each **2 to 8, never more than this machine's
   processors less two** (what CPUQuota counts; a four-processor machine gives agents two), the
   background never more than while someone waits.
2. **The web service decides the class** when it hands a run out: a person waits on it (their own
   question or console run, or a hand-off or follow-up made for one), or nobody does. It then asks
   the helper for the registered operation **`agents.runtime.cpu`** (low, owner, run by BoxPilot
   itself like the TLS renewal, on a lane of its own so a question never waits behind an upgrade),
   which runs `systemctl set-property --runtime boxpilot-agents.service CPUQuota=<n×100>%` - a
   drop-in under `/run`, gone at the next boot - and holds the numbers to the machine's ceiling again,
   whatever it was asked (`server/agents/cpu.mjs`).
3. **A raise never goes without its way back.** It arms a transient timer (`systemd-run --on-active`,
   `boxpilot-agents-cpu-reset`, collected once it has run) that sets the background quota after the
   run's longest time plus two minutes; each raise re-arms it for its own run. A raise whose timer
   cannot be set is taken back at once and the run goes at the background number. The web service
   also lowers it as soon as nobody waits (after the run, on the tick, after the kill switch, at
   start after a restart of BoxPilot).
4. **Threads follow the processors**, one each, never more than the physical cores (sysfs); a run
   whose raise could not be set gets the background number's threads. The runtime already restarts
   the model server when its threads change. Speeds are measured and kept per thread count, and a
   run at a count not yet measured plans with the next lower one's (slower, so never too short).
5. The trace says what each run was given ("with 8 processors and 8 model threads while you wait"),
   the Usage tab shows the quota set now and both numbers, and the audit records each change.

### Consequences

- A question after background work costs a model restart (a few seconds) and a cold prompt cache;
  background work in quiet hours usually finds the model server stopped by its idle timer anyway.
- Nothing else about the unit moves: idle weight, `Nice=19`, idle I/O, `MemoryMax=8G`, no swap,
  loopback only. Idle is still no model server at all, whatever the quota.
- A helper call per class change (tens of milliseconds); none between runs of the same class.
- `agents-caps` (both LTS releases) now sets the background quota, raises it with the helper's own
  code while the fake model burns three threads, reads it in the cgroup and in the load, checks idle
  priority and the memory cap while raised, and watches the timer put it back with nobody asking.
- The owner's bound "never more than physical cores minus 2" is read as processors minus two: on
  their 8-core, 16-processor server a literal physical-cores bound would be 6 and forbid the eight
  they chose. Threads are what is held to the physical cores.
- **Measured** (`agents-bench.yml` run 36657859664: Qwen 3.5 4B under Unsloth, the owner's first
  question twice and a typical one, on a four-processor GitHub runner, an AMD EPYC 7763 with two
  cores): two threads under 200% read 14.1-14.7 tokens a second and wrote 5.3-6.9; **four threads
  under the same 200% read 7.5-7.8 and wrote 2.9-3.9, about half**, and the owner's question took
  436 s against 257 s. That is option (a)'s cost, and why threads follow the processors. Four threads
  under 400% read 14.6-15.4 and wrote 6.2-8.4, little more than two under 200%: the runner's two
  cores give two threads what four processors would. What eight threads under 800% gain on the
  owner's eight cores is not measurable on a four-processor runner; the owner's Usage tab keeps
  speeds per thread count, so their first questions at eight will show it.

## ADR-010: thirteen looks, each built to match its drawing

### Context

ADR-004 gave BoxPilot one design with two views, the Launcher on Home and the Command Center
everywhere else. The owner liked both and asked how one of them could cover the whole site. The
study `docs/design-directions/05-looks.html` (2026-09-30) drew three ways to make it one look and
ten more directions; the owner chose to have all thirteen, picked in a new Appearance page, and
asked that each built look match its drawing, not resemble it.

### Decision

- **A look is a skin and a Home.** The skin is one set of values for the tokens every page already
  reads (the Command Center's `--cc-*` family, the fonts, the radii) plus the look's own surfaces,
  textures, top bar and way around, in `src/looks/<id>/skin.css`, every selector under
  `:root[data-look="<id>"]`. The Home is `src/looks/<id>/Home.tsx`, reading the same facts and the
  same list of what needs you as every other Home, with every fix going through the approval
  dialog at its tier. No page carries look code; a page that draws something of its own per look
  does it through a slot (Storage's lead).
- **The looks:** Home + Ops (the default: Home's wallpaper and glass as the frame, the console's
  figures inside), Launcher (Home's world on every page), Command Center (the console on every
  page, Home included), Aqua, Blueprint, Phosphor, Rack Panel, Swiss Poster, Toybox, Glass
  Cockpit, E-Ink, Quest and Transit Map. Each says whether it has light and dark or one of them.
- **The way around is the look's:** a glass sidebar, the Launcher's dock, the console's rail,
  soft keys along the bottom, or a line of words across the top (`data-nav`). A phone always gets
  the dock.
- **Kept per browser**, beside light and dark (`localStorage`, applied before first paint), so a
  phone and a wall screen can each keep their own. "Where it applies" can keep today's Launcher on
  Home only; Command Center with "Not Home" is exactly the interface before this decision. The
  glass looks also take an accent, a wallpaper and solid panels.
- **Measured against the drawing.** `scripts/look-check.mjs refs` draws the study's reference
  pictures (`docs/design-directions/05-looks/refs/`); `look-check.mjs look <id>` scores the demo's
  screenshots against them (colour block by block, edges, palette) and writes side-by-side
  pictures for a person to judge.
- **The looks' typefaces** (Archivo, B612, B612 Mono, Barlow Condensed, Fredoka, Literata, Martian
  Mono, Overpass, PT Sans, Pixelify Sans, Share Tech Mono, VT323; all OFL-1.1) are served by
  BoxPilot like the first three, fetched only when a look draws them and cached then, not on
  install.

### Consequences

A page restyled in one look is restyled in all of them, because they share its classes; a change
to a shared component is checked against every look's screenshots, not one. Status and risk keep
their meaning in every look, and a look without colour (E-Ink) carries them in shapes and words.
The skins ride in the first stylesheet so a page never paints in one look and then another; each
Home is its own chunk.

### Addendum (2026-12-25): a fourteenth look, Raygui

The owner asked whether [raygui](https://github.com/raysan5/raygui) could be used here. It draws
into a raylib window or canvas, so it cannot replace pages that need text selection, a keyboard
order and a screen reader; the owner chose to borrow its appearance only. The look has no drawing in
the study: its reference is raygui 5.0's own "genesis" style. Its icons are raygui's bitmaps turned
into SVG paths (zlib license, notice in `src/looks/raygui/iconPaths.ts`), and its font is Pixel
Operator (CC0 1.0, text beside the font). The font is sharp only at 16 px and its multiples, so the
skin sets one text size for every page. The hosted demo has it in its Look menu and opens in Home +
Ops, light (owner, the same day): the look a new install starts in is the one to show a newcomer.

## ADR-011: apps reach the internet through a Cloudflare tunnel BoxPilot manages with an API token

**Date:** 2026-10-03 · **Status:** Accepted (M42, shipped) · **Builds on:** ADR-001 (one
registry, risk tiers), ADR-003 (owner reads), M13.7's credential store.

### Context

The owner wants to share things with people who are not on the tailnet, first Pingvin Share for
sending large files. Everything BoxPilot publishes today is on the home network or the tailnet.
Opening a port on the router would put the server's address on the internet and is not something
BoxPilot can see or change (ADR-008: the router stays the owner's). The catalog has had Cloudflare
Tunnel (`cloudflared`) for a while, but using it meant the Cloudflare Zero Trust dashboard: make a
tunnel, copy its token into the app's settings, then add each public hostname by hand with this
server's address and the app's port. BoxPilot could not see any of it (the runbook said so).

Cloudflare's API can do every one of those steps with one API token: list the owner's domains,
make a tunnel whose routes Cloudflare keeps ("remotely managed", `config_src: cloudflare`), read
its run token, set its routes (`ingress`), and add the DNS name. The helper has no network
(`PrivateNetwork=true`); the root task runner (`boxpilot-run@`) does.

### Decision

1. **One tunnel per server, made and managed by BoxPilot.** The owner pastes an API token with
   exactly *Account · Cloudflare Tunnel · Edit*, *Zone · DNS · Edit* and *Zone · Zone · Read*.
   Connect (`cloudflare.connect`, high, owner) checks it by listing the active domains, takes the
   account they belong to, finds the tunnel `boxpilot-<this server's name>` or makes it (remotely
   managed), saves its run token, and installs the catalog's Cloudflare Tunnel app with it. An app
   that is already running a tunnel the token can reach keeps it: that tunnel becomes BoxPilot's,
   its names are left as they are and its key is not replaced (M65.3: a connect that gave the app a
   new tunnel's key took the owner's site off the internet for three minutes). A running tunnel
   the token cannot reach is replaced only when the owner says so, and its key is kept first.
   Nothing is published by connecting. A token Cloudflare refuses is not kept; the one saved before stays.
2. **Secrets stay in the credential store.** `cloudflare-api-token` and `cloudflare-tunnel-token`
   live in the root-only store. The API token rides the ordinary secret-parameter path once (staged
   in memory, `[secret]` in every record) and is read afterwards only by the root tasks, which put
   it in one `Authorization` header, never follow a redirect with it, and scrub it from any error.
   Neither token is in a log line, a job result, an answer to the page, or the state file.
3. **The network calls are tasks; the helper does the rest.** `server/tasks/cloudflare.mjs`
   (connect, publish, unpublish, check) talks to Cloudflare through `server/cloudflare-api.mjs`.
   The helper reads the record, works out which port an app listens on, and installs or starts the
   tunnel app. BoxPilot's record of what it made is `/var/lib/boxpilot-managed/cloudflare-tunnel.json`
   (0600): the account, the tunnel, the domains, and each published name with its DNS record id.
4. **Publish one name per app, at a tier that matches what it does.** `cloudflare.publish` (high,
   owner, the full name typed to confirm) takes an installed app, one of its TCP ports, a domain
   and one DNS label (never the bare domain). The tunnel app shares the host's network
   (`network: host` in its manifest), so every app is `http://127.0.0.1:<port>` (or `https://`, its
   own certificate unchecked, when the owner says the port speaks HTTPS), whether it listens on the
   home network or on this server only; a port bound only to the tailnet address is refused with the
   way to change it. The route goes in first, every route BoxPilot did not make is kept in its
   order, and the catch-all stays last; then the CNAME (`<tunnel id>.cfargotunnel.com`, proxied,
   commented `BoxPilot: <app>`) is added, or BoxPilot's own is kept.
5. **Never touch what BoxPilot did not make.** A name that already has any DNS record other than a
   CNAME to this tunnel is refused ("already points somewhere else; BoxPilot will not replace it").
   Unpublishing (`cloudflare.unpublish`, medium) removes only BoxPilot's rule for that name and
   deletes the DNS record only when it is the one BoxPilot recorded and it still points at the
   tunnel. Disconnecting (`cloudflare.disconnect`, medium) forgets the API token only: the tunnel and
   what is published keep working, because the tunnel app runs with the tunnel's own key.
6. **Reads.** `cloudflare.tunnel.inspect` (owner) answers from the record and the credential names
   with no network; `cloudflare.tunnel.check` (owner) asks Cloudflare for the tunnel's health, its
   connectors and the names it routes, so the Tunnel tab shows a name missing there or one added in
   the dashboard.
7. **Login walls are not part of this.** Cloudflare Access (a sign-in in front of a published app)
   is the next step. Until then the preview, the tab and the runbook say plainly that anyone with the
   address can open a published app, and that the app's own sign-in is the only lock.

### Consequences

- The owner never opens the Cloudflare dashboard or the router to share an app; the runbook lists
  what BoxPilot published, and says that names added in the dashboard are not in its record.
- The API token can change the owner's DNS for the zones it covers, so it is owner-only, high to
  save, and can be forgotten in one click without taking anything down.
- The Cloudflare Tunnel app moves to the host's network. An installed copy picks it up when it is
  next reconfigured, which Connect does. A tunnel the owner made by hand in the dashboard keeps
  working: hostnames sent to this server's LAN address still reach it, and `http://127.0.0.1:<port>`
  now reaches every app, including one that listens on this server only.
- One tunnel and one account per server: a token covering several accounts uses the account of the
  first domain listed, and domains in the others are not offered.
- BoxPilot's record can drift from Cloudflare when the owner edits the tunnel in the dashboard;
  Check with Cloudflare shows it, and publishing again repairs a missing route.
- **Addendum (2026-10-05, sweep 1): BoxPilot's own credentials are not the owner's to send.**
  `http.request` (medium, M13.7) sends a saved credential by name, in any header, to any address,
  so a session that never gave the password, or an agent's proposed step, could have posted
  `cloudflare-api-token` anywhere at a tier below the one that saved it. The names BoxPilot writes
  itself (`managedCredentialNames` in `server/credentials.mjs`: the two Cloudflare tokens,
  `heartbeat-url`, `zulip-agents-bot`) are refused by `http.request`'s parameter check (where an
  agent's plan is checked too) and again in its root task, by `agents.connector.sync`, and by Save
  and Remove a credential, so only their own operations write or remove them. The tunnel's run token
  has no remove of its own, so it stays until Connect replaces it.

## ADR-012: agents share their findings, by a permission each, and re-read live facts before any card

**Date:** 2026-10-04 · **Status:** Accepted (M44, shipped) · **Builds on:** ADR-005 (agents read
through the web service and only propose), ADR-006 (prompts built for the cache), ADR-009 (four
processors in the background).

### Context

The owner asked: when an agent needs some data, check with the other agents first; no agent
should spend a CPU's minutes gathering what another gathered an hour ago. On the owner's server a
question costs minutes (the Environment Scout's survey needed about 200 s of model time at eight
threads, twice that in the background), and the Server Keeper, the default supervisor, started a
specialist's run for every subtask it handed over, whatever that specialist had found since. Agents
could already share notes (`memory.share`), but only notes an agent chose to write, offered by
word-matching recall alongside everything else it remembered, with no freshness the reader could
rely on and no way for a supervisor to take one instead of a run. The owner left open whether this
is one switch or a permission.

### Options weighed

- **(a) One switch for every agent.** Simple, but the IT Support helper and the House Guide answer
  people who may read less than the owner, and an owner may want one agent's conclusions kept to
  itself (one being tuned, say). Rejected.
- **(b) A permission each way, per agent, on by default.** Chosen: "Shares its findings with the
  other agents" and "Uses the other agents' findings" on each agent's Build tab.
- **(c) Cache the tools' outputs, not the agents' conclusions.** Reads are cheap (milliseconds);
  what costs minutes is the model reading them and writing a conclusion. A cache of tool output
  saves nothing that matters, and stale facts would look current. Rejected.
- **(d) Let the model ask another agent with a new tool.** One more tool for a small model to choose
  between, and a call per question. Rejected: the findings come with the request instead.

### Decision

1. **A finding is a conclusion, kept as one shared note per agent and kind.** When an agent that
   shares finishes its routine run (its schedule, or the console's run without a question), or an
   answer it checked against its tools (M40's check ran) to a question, a hand-off or a supervisor's
   follow-up, its answer is kept as its "routine" or "answer" finding, replacing the last one: never
   a pile. Its words without the run's [T] citations, whole up to a note's 2,000 characters, else its
   lead and the first sentence of each item, said to be shortened. Never from a run whose tools read
   something that looked like an instruction, a run that ended degraded, or one that asked back; one
   whose check was not sure says so ("unsure"), as does one cut short by a limit ("partial"). An
   evaluation, a learning run, an event or a webhook leaves none.
2. **Freshness is the agent's own cadence, in one helper** (`findingFreshMs`): weekly 7 days, daily
   26 hours, every six hours 7, hourly 2, an agent that only answers 24; an answer never more than a
   day. A stale finding is offered to nobody.
3. **The run's role goes with it.** A finding carries the role of the run that found it; another
   agent's run is offered it only if it reads at least as much (`roleAtLeast`), the same rule as
   shared notes. A viewer asking the House Guide is never offered what the Scout's owner run found.
4. **Offered before planning, as data.** An agent that uses findings gets the other agents' fresh
   ones it may read that share words with what it was asked (or with its job, for routine work), at
   most three, each cut to 900 characters, in the request as `<finding id="F1" from=... age=...
   trust="untrusted">`, sanitized and boxed like tool output. It cites them as [F1]; the check
   before answering holds such a claim to the finding's words. The planner and the system message
   say, in the same words every run (ADR-006): if a finding answers it, answer from it, say how old
   it is, and do not read the same facts again or hand the question to that agent.
5. **Live facts are re-read before any card.** A finding is a conclusion, not evidence for a
   change: the rules say to read live facts with a tool before proposing a plan, when the request
   asks for a fresh check ("check now", "check again", "a fresh look", "right now"), or when no
   finding answers it. A request that asks for a fresh check is offered no findings at all, and the
   trace says so.
6. **A supervisor takes a fresh finding instead of a run.** When it hands a subtask to a specialist
   that shares, and that specialist's fresh finding answers it (two of the subtask's words, or half
   of a short one; never an unsure or partial one), the finding is the specialist's answer, at once,
   cited like any tool output; no specialist run, no follow-up run. The trace says "Used X's finding
   from 3 hours ago instead of running it again"; the run's usage counts it (`runsSaved`), and the
   Usage tab shows the runs saved this week. A fresh-check request runs the specialist as before.
7. **Turning sharing off forgets** what the agent shared. Agents saved before keep their budgets and
   everything else, and get the two switches as their template would give them, once, as a version
   BoxPilot made and said so.

### Consequences

- A finding costs no model time to keep: it is the answer the run already wrote. Offering costs at
  most three findings' worth of prompt (about 700 tokens, read by the planner and the first call to
  act) only when something bears on the request; a stale or unrelated finding costs nothing.
- Word-matching decides relevance, so a finding can be offered that does not quite answer; the
  model is told to read with a tool when it does not, and the check holds what it took from one.
  Matching by meaning (the embeddings memory already has) is the next step if words fall short.
- The owner sees both lists on each agent's Memory tab - what it shared and what it can use, with
  age and freshness - and can forget a finding there.
- A finding is the specialist's conclusion at its own role and time: a supervisor's answer built on
  it is as fresh as the finding, and says how old it is.

## ADR-013: agents may use Claude through a gateway, and may act under grants inside the approval tiers

**Date:** 2026-10-08 · **Status:** Accepted (M45, shipped) · **Changes:** ADR-005 §9 ("local
only") and ADR-005's "agents propose, never act". **Builds on:** ADR-001 (risk tiers), ADR-002
(delegated consent for unattended jobs), ADR-003 (operator-gated reads), ADR-012 (live facts read
again before any card). **Design:** `docs/HARNESS.md`.

### Context

The owner asked for an agent harness that works well with BoxPilot first and can be used on its
own later, with agents that carry out multi-step jobs through the approval tiers, on the local
model or on Claude, routed per task. The local model (Qwen 3.5 4B on four processors) answers
grounded questions well since M40, but is slow (a survey takes minutes), holds 8,192 tokens, and is
weakest at long plans. Two decisions stood in the way: agents reach no model off the box
(ADR-005 §9), and agents only propose (ADR-005), so a person creates every job by hand.

### Options weighed

- **(a) Keep both walls; tune the local model.** Free and private, but the long plans the owner
  asked for are where a 4B model fails, and no amount of tuning makes it act. Rejected as the whole
  answer; the local model stays the default route.
- **(b) Let the runner call Claude directly.** Simplest, but the runner would need the internet and
  the key, undoing its sandbox (no network but loopback, no secrets but its own token). Rejected.
- **(c) A gateway process that holds the key and alone reaches the API.** Chosen. The runner keeps
  its sandbox; the web service applies policy, budget and the data policy and still holds no
  secret; the gateway holds the key from a root-owned file through `LoadCredential`, sends to one
  host, and enforces the monthly cap again.
- **(d) Let agents run any operation their allowlist names.** Rejected: the allowlist says what an
  agent may suggest, not what the owner is willing to have done without them.
- **(e) Grants per operation, inside the tiers.** Chosen: Propose, Ask (low and medium) or Run (low
  only), with fences no grant opens.

### Decision

1. **Models.** A run uses one model, chosen before it starts: the local model or Claude. Per agent,
   local, Claude or auto (`docs/HARNESS.md` → The router). Claude is reached only through
   `boxpilot-model-gateway.service`; the runner keeps `IPAddressDeny=any`. The key is set by
   `agents.cloud.connect` (high, owner) and removed by `agents.cloud.disconnect` (medium). The
   default model is Claude Opus 5.5; the owner may choose another in Settings.
2. **Money.** A monthly cap in dollars, set when Claude is connected, enforced by the web service
   and again by the gateway. A warning at 80%; at the cap every route is local until the month ends
   or the owner raises it.
3. **What leaves the box.** Per agent: Never (every agent made before M45), Redacted (the default
   after: secrets removed, names that identify the house replaced with stand-ins mapped back on the
   box), or As is. Owner documents and connector imports go only if named. A viewer's run goes to
   Claude only if the agent allows it.
4. **Agents act under grants, inside the tiers.** Per operation in the agent's allowlist: Propose (a
   card), Ask (the agent stages the job and a person approves it at its tier; low and medium) or
   Run (the job runs under the maker's delegated consent, as ADR-002's schedules and flows do; low
   only). The job's person is the agent's maker; the audit names the agent.
5. **Fences no grant opens.** High risk is always a card. A run that read something that looked like
   an instruction stages nothing. A run a viewer started never acts. "Always ask for the password"
   makes every grant at most Ask. Internal and elevated-only operations are never offered. At most
   3 operations a run and 20 a day per agent; an approval not given within an hour drops the job.
   Live facts are read again before acting (ADR-012) and the effect is checked after.
6. **The harness is its own package.** `packages/harness/` imports nothing from BoxPilot, and a test
   holds it to that; BoxPilot is its first host.

**As built (M45.5).** An agent never waits inside a run: the runner serves every agent, and an hour
held for an approval would stop all of them. The run that stages a job ends there; when the job
ends (it ran, a person approved and it ran, it failed, or it was dropped) a follow-up run reads
what became of it, checks the effect with a read of its own, and answers, as a supervisor's
follow-up does after its hand-offs. A follow-up acts no further. Two fences were added while
building it: no grant covers an operation that changes how agents run (`agents.*`: their model,
Claude, their chat, their connectors), and leave never travels in an exported or imported
definition. "Live facts read again" is held by the service: a run carries out nothing until it has
read the server with one of its tools.

**As built (M45.8).** The run loop, the answer check, injection defence, the redactor and the local
model client live in the harness; BoxPilot's runner is a host built from them, and a command line
is the second host, proving the package stands alone. What stays BoxPilot's: the planner (it names
BoxPilot's tools), the tool catalog, taint that follows text through notes, hand-offs and findings,
grants, jobs and plans, and the evaluation against BoxPilot's world.

### Consequences

- The owner can let an agent do routine low-risk work (restart a stopped app, refresh package
  lists, take a backup) without a click, and see every such job in Activity with the agent named.
- Some of the house's facts, redacted, leave the box when the owner connects Claude and an agent
  routes there; the trace of every Claude run says what policy applied and what it cost.
- The local model keeps doing what it does well, privately and for free; Claude is used where the
  router or the owner sends it.
- Five places that refuse a remote model stay as they are for the local runtime; the remote path is
  new code with its own tests, not a loosened guard.

## ADR-014: agents learn from what the owner approves by geometry, not by volume

**Date:** 2026-10-09 · **Status:** Accepted (M46, shipped) · **Builds on:** ADR-012 (findings and
live facts), ADR-013 (the harness, the router, grants). **Design:** `docs/HARNESS.md` → Examples.

### Context

After M45 the owner asked to improve the agent platform and the quality of what the local model
learns, and to look at "geometric training options instead of brute force". BoxPilot's agents run
on a 4B model on a CPU-only server that must run cool (M37), so no training runs on the box. What
the model is shown is the only lever there, and until now it was shown no example of a good plan:
the planner had one synthetic JSON skeleton, and its known failures are choices between near
neighbours (`apps.list` for "where does Pi-hole run", twice, M40). Memory recall ranked by
similarity alone, so the nearest k items were mostly the same item k times.

The roadmap already asked, at the end of M44, for the owner's approvals to be collected as
examples and, only if it beats the base model on the evaluations, for a GPU fine-tune of a small
"BoxPilot skills" adapter.

### Options weighed

- **(a) More context and more tries.** Show the planner every approved example, raise the step
  and retry limits, ask Claude for a second opinion more often. Rejected: a 4B model holds 8,192
  tokens and reads about 50 a second on four processors; every example shown costs seconds, and
  repeats teach nothing new. This is the brute force the owner asked to move away from.
- **(b) Geometric selection of what is shown.** Chosen. Examples carry embeddings (the memory
  index already makes them, 384 dimensions, 26 ms each). Before a plan, a few are picked by where
  they sit around the request: the nearest, one from the other side of the nearest decision (a
  different tool for a request that looks alike), and the rest by maximal marginal relevance, with
  near-duplicates never shown twice. Three lines, about 60 tokens, chosen in the runner where the
  model is. The rules are pure arithmetic in the harness core (`core/examples.mjs`), tested on
  their own; the stand-in model reads them as a model would.
- **(c) Fine-tune on the box.** Rejected: there is no GPU, and the server must never run hot.
- **(d) Fine-tune elsewhere, geometrically.** Kept for M46.3 as an export and a recipe, not a
  feature: the example book exported as training data with the house's names replaced by
  stand-ins, and a recipe that prefers adapters which preserve the base model's geometry (DoRA's
  magnitude-direction split, orthogonal fine-tuning's rotations that keep the angles between
  neurons) over a full fine-tune, trained on a GPU machine and brought back as a GGUF only if it
  beats the base model on the evaluations. Nothing in BoxPilot calls a trainer.

### Decision

1. **The example book.** `agent_examples`: a request and the plan that served it (the tools it
   read), with the answer, kept when a person approved the work: a card staged, a thumbs up, an
   answer kept as a finding, an evaluation question answered right. A thumbs down takes it back.
   Each template ships with examples of its own, chosen to sit on the boundaries a small model gets
   wrong; agents made before get them once. A run that read something like an instruction, asked
   back, or made no plan leaves none; a request that itself reads like an instruction is never
   kept. Requests are redacted. At most 300 kept per agent besides the seeds.
2. **Demonstrations by geometry.** The web service sends the runner a pool (all of them while there
   are few; the nearest by words and every seed past that), each with its vector when the index has
   made one. The runner embeds the request on the local model, picks up to three (nearest,
   contrast, diverse), and puts them in the planner's user message after the request, never in the
   system message, which stays the same bytes for the prompt cache. The trace says which were shown
   and why. On Claude the pick goes by words: the request is not embedded off the box for this.
3. **The book is the owner's and the maker's.** Read and pruned from the API (`GET
   /agents/:id/examples`, `DELETE /agents/:id/examples/:exampleId`); the Memory tab shows it. No
   example leaves the box unless the owner exports it (M46.3), with stand-ins.

### Consequences

- The planner's tool choice improves where it was weakest, for the cost of three short lines a run,
  and keeps improving as the owner approves work; what the owner marks wrong is unlearned at once.
- The memory index embeds examples in quiet hours like notes and episodes: tens of short texts, a
  few seconds of model time once.
- Training stays off the box. If the owner trains an adapter elsewhere, the gate is the same
  evaluation that gates everything else: it ships only if it beats the base model.

## ADR-015: a medium operation is high when what it acts on is

**Date:** 2026-10-18 · **Status:** Accepted

### Context

An operator may stage and approve a medium-risk job alone, with no password (ADR-001). A review of
the root-side operations found medium operations that reach what a high one guards:

- `samba.apply` and `nfs.apply` could share `/home/<admin>`. Samba forces writes as the folder's
  owner and NFS squashes every client to it, so whoever reaches the share writes that account's
  `~/.ssh`: a shell as the sudo-group admin, past `users.keys.import` and `users.sudo.set` (high).
- `users.add` with a GitHub user installs that user's keys: `users.keys.import` by another door.
- `apt.remove openssh-server` (or `ufw`, `tailscale`) and `service.action start nftables.service`
  (whose unit flushes the whole ruleset) cut off SSH or turn the firewall off, which the critical-unit
  guard and `firewall.set` keep for the owner.
- Mounting a NAS as `boxpilot-backup` chooses where `backup.sync` copies every app's `.env` and the
  database: sending data off the box, which is the owner's everywhere else (`backup.cloud.*`).
- `service.action` could stop or restart a `boxpilot-run@` root task, and `app.backup.delete` let an
  operator remove every app's backups.
- Installing the Cloudflare Tunnel app, or reconfiguring it, with a token from someone's own
  Cloudflare account routes the internet to any port on 127.0.0.1 (the app runs on the host's
  network), while `cloudflare.publish` is owner-only and high.
- `app.backup` with `keep: 1` prunes every older backup: `app.backup.delete` by another door.
- `app.serve.withdraw` could withdraw the tailnet address BoxPilot itself is served at, cutting off
  tailnet browsers and Tailscale sign-in.
- `app.install` and `app.reconfigure` accept any data folder outside the system deny list. A
  configurable volume pointed at `/var/spool/cron` or an admin's home is mounted read-write into a
  container that often runs as root: a crontab or `~/.ssh/authorized_keys` written from inside is
  root or a shell on this server.
- A share of a service account's home outside `/home` (Ubuntu's `postgres` logs in with a shell at
  `/var/lib/postgresql`) writes as that account just as a share under `/home` does. `apt-get
  install` removes what Conflicts with the new package, and `remove --auto-remove` takes what
  depends on the removed one, so a protected package can go without being named. `app.backup.many`
  takes `keep` like `app.backup`.
- An app given port 443 and then served (`app.serve.set`) replaced the Serve entry BoxPilot is
  reached at; withdrawing it, or moving the app back to the home network, took that address down.
- `dns.names.apply` pointed every app's name at any address; `tailscale.set` offered the LAN,
  Docker's or libvirt's networks to the tailnet; `space.cleanup` could cut the journal, with its
  sudo and SSH history, to a day.

### Decision

1. **The tier follows the target.** `server/ops/escalation.mjs` holds one risk hook per operation
   that raises it to high for those targets: a share or export under `/home`, an account created with
   keys, a protected package, a packet-filter unit, a mount at the backup destination, a new tunnel
   token, a backup that keeps fewer than housekeeping does (3), BoxPilot's own Serve address, and
   an app data folder outside `/mnt`, `/media` and `/srv` (`dataRoots`). A share counts as a home
   when it is inside, or holds, any account's home that has a login shell in `/etc/passwd`, and the
   Samba and NFS tasks check the folder a link leads to against the same homes. Installs and
   selected upgrades pass `--no-remove`, so installing needs no hook; a removal or an autoremove
   whose plan (`apt-get -s`) takes a protected package nobody named is refused. Local names that point anywhere but this server, an exit node or
   advertised routes, and a cleanup that leaves less than a week of history (or 256 MiB of journal)
   are high. An app's tailnet switch refuses a port whose Serve entry forwards to anything but that
   app, and a share is not mounted over a folder that holds files.
   The Cloudflare Tunnel manifest is high, so installing it is too. Hooks only
   raise a tier, and the jobs service, flows, the scheduler and the agents' plans already take the
   tier from them, so a raised job needs the owner and a password and can never run unattended.
2. **A link is not a way around a tier.** Samba and NFS refuse a folder that reaches a home only
   through a link: the tier was decided on the path as written.
3. **Refuse what has no legitimate caller.** `service.action` refuses `boxpilot-run@` units.
   `app.backup.delete` is owner-only.
4. **Not refused outright.** Sharing a home folder, removing a firewall package or using nftables
   directly stay possible: they are the owner's, with a password, as ADR-001 intends.

### Consequences

- A whole-configuration apply (`samba.apply`, `nfs.apply`) that still lists a share under `/home`
  is high every time it is applied, until that share moves.
- The interface's static tiers (`src/ui/operationRisk.ts`) still say medium for these operations;
  the approval dialog takes the staged tier from the server, which is the one that counts.
- New medium operations whose parameters reach SSH, the firewall, accounts or off-box copies get a
  hook here rather than a new special case in the job layer.

## ADR-016: catalog images are pinned by digest, and rollback goes back to the digest that ran

**Date:** 2026-10-18 · **Status:** Accepted (implemented: every manifest pins a digest)

*Note, 2026-11-10: all 175 manifests now carry `@sha256`, rollback goes back to the recorded digest,
and `scripts/catalog-check-images.mjs` compares the pinned digests. The text below is as proposed.*

### Context

A catalog manifest names an image by tag (`vaultwarden/server:1.37.1-alpine`). 2 of 170 manifests
also pin a digest; the schema already accepts `repo:tag@sha256:…` and the App sheet shows "digest
pinned". A tag is a pointer the publisher can move:

- Some publishers rebuild a version tag for base-image fixes (LinuxServer's `version-*` tags, for
  one). Two servers installing "1.2.3" a week apart can run different bytes, and nothing records
  which.
- A rollback (`app.rollback`) redeploys the previous *tag* and pulls it again. If the tag moved,
  the rollback lands on bytes the app never ran, and reports success.
- A compromised registry account can repoint a tag. `catalog-check-images` checks that a tag
  exists, not that it still points where it did.

#485 already keeps restored backups and saved history to the catalog's own repository. This
is the remaining half: which bytes inside that repository.

### Proposal

1. **Manifests carry `tag@sha256:digest`.** `catalog-update-images.mjs --write` writes the digest it
   resolved next to the tag it chose (the registry's `Docker-Content-Digest` for the multi-arch
   index), so the weekly catalog-updates pull request shows both moving together. A one-off run
   pins the 168 manifests that have no digest yet.
2. **`catalog-check-images` fails on the drift that reaches this project.** It already does a HEAD
   on each manifest. It also compares `Docker-Content-Digest` with the pinned digest; when they
   differ it reads both indexes and compares the per-platform manifest digests for the platforms
   BoxPilot runs on, `linux/amd64` and `linux/arm64` (any variant; `unknown/unknown` attestation
   entries are not images). A targeted platform whose manifest moved or went is `MOVED` and fails,
   naming the platform. When only the other platforms moved it is `RESTACK`: a word of its own
   beside `ok`, `MISSING` and `NODIGST`, which names what was rebuilt and does not fail the run.
   Nothing unverifiable reads as a pass — a pinned index the registry no longer serves, a reference
   that is not an index, and a tag the registry gives no digest for all still fail. So a moved tag
   becomes a reviewed change instead of a silent one, and a pin that is stale but harmless moves in
   the weekly catalog-updates pull request instead of an emergency one.

   The *pin* stays the index digest, so every server installs the same bytes and Docker resolves
   the platform under it; it is the *check* that is platform-aware, and `catalog-pin-digests.mjs`
   keeps writing the index digest. An index is rewritten whole when any one platform under it is
   re-pushed, so its digest changing is not by itself the image changing. On 2026-10-22 five pins
   drifted in one day — monica, phpmyadmin, memcached (twice, hours apart), guacamole and redis —
   and each failed every open catalog pull request until someone re-pinned it (#568, #569, #571,
   #572). Three of them were provably nothing for the machines BoxPilot runs on: monica and
   phpmyadmin had rebuilt `linux/ppc64le` alone, with amd64 byte for byte the manifest already
   pinned; and for `redis:8.10.2-alpine`, 14 of the index's 16 manifests were the same objects as
   before — only `linux/ppc64le` and its attestation were new, while amd64 and arm64/v8 were the
   manifests the old index named, their configs still reading the same created time. memcached's
   arm64 did move, and Guacamole's publisher rebuilt both arches, so those two stay failures under
   this rule. Replaying all five against the registry gives exactly that: three `RESTACK`, two
   `MOVED`. By the evening `postgres:16.15-alpine` had restacked on `linux/ppc64le` too, which is
   one more red weekly run across the eleven manifests that share it.
3. **Update history stores the digest that ran.** Before an update, the deployer reads the running
   container's `RepoDigests` and records `repo@sha256:…` beside the tag in `updateHistory`. Rollback
   deploys that digest when it is the same repository as the catalog's (`catalogImagePin` already
   enforces the repository), and falls back to the tag only for history written before this.
4. **Sidecars too.** The same pin, check and history apply to sidecar images.

### Consequences

- What a server runs is reproducible from the manifest, and a rollback is the bytes that ran.
- A publisher's silent rebuild of what a server runs shows up as a failed check and then a catalog
  pull request. The cost is one more review in the weekly update when that happens.
- A rebuild of a platform no BoxPilot server pulls is reported and not escalated, so the weekly run
  and the open catalog pull requests stay green through it. Three of 2026-10-22's five drifts were
  that, and would have waited for the weekly `--refresh` instead of stopping every catalog branch.
- Digests are per index, so multi-arch images keep working: Docker picks the platform under the
  pinned index, and the check reads that index to tell a rebuild this project runs from one it does
  not. It costs two manifest GETs for an image that drifted. (Since the addendum below it also reads
  the index of one that did not, except on Docker Hub, where that read is counted.)
- A `RESTACK` leaves the pin stale until the next `--refresh`, and an install in between pulls the
  index that was pinned: still served, still the same amd64 and arm64 bytes. If a publisher ever
  collects that index, installs fail and the check says the registry no longer serves the pinned
  digest, which is a failure, not a restack.
- Not covered: signature verification (cosign) and catalog signing, which remain on the roadmap
  (M3.1 "signature check") and need keys the owner holds.

### Decision needed

Accept 1–4 as one change, or take 3 alone (rollback by digest, no catalog churn).

**Addendum, 2026-12-23: the check also asks for the images under the pin.** The three
platform images of `forgejo:16.0.2` were gone from Codeberg while the index was still there. The tag
answered 200 with the pinned digest, so the check said `ok`, and the image a new install has to pull
answered `MANIFEST_UNKNOWN`. So:

- For a pin that has not moved, and for a `RESTACK`, the check sends a HEAD for each `linux/amd64` and
  `linux/arm64` manifest under the pinned index. One that answers 404 is `NOIMAGE` and fails the run.
  `--refresh` cannot repair it, because the tag still names the pin: the manifest needs another tag.
- Anything else that is not a 200 is `UNREAD`, which fails as well. A limit or an outage is not
  evidence of a deletion, and it is not a pass. A 429 is waited out once for each host in a run.
- Docker Hub allows 100 anonymous manifest GETs an hour for each address. HEADs are not counted, but
  reading the 120 indexes the catalog pins there would be. Docker Hub's web API
  (`hub.docker.com/v2/namespaces/…/tags/…`) lists the same platform digests under a limit of its own,
  180 a minute, so they are read there. Its answer is used only while it names the pinned digest;
  otherwise that one index is read from the registry. Every other registry is asked for the index.
  The first full run (214 references, 191 different) took 13 seconds, made no counted read and found
  no image in Forgejo's state but Forgejo's.

Not covered:

- The layers and the config behind a platform's manifest. A registry that deletes those and keeps the
  manifest still reads as `ok`. Asking would take a GET of each platform's manifest, which Docker Hub
  counts.
- An image that is not there for one platform from the start. Fifteen of the catalog's images are for
  amd64 alone; the check confirms what the index lists and does not say that arm64 is missing.
- The time between two runs. The check runs on Mondays and on a pull request that touches the catalog,
  so an image deleted on a Tuesday can fail installs for six days before anything says so.
- The images a server already runs, and the digest its rollback goes back to (point 3). A deleted
  image keeps running; pulling it again fails.

## ADR-017: Tailscale Serve reaches BoxPilot over a socket only it and root can open

**Date:** 2026-10-19 · **Status:** Accepted

### Context

Behind Tailscale Serve every request arrives from loopback with the caller's tailnet address
(`X-Forwarded-For`) and login (`Tailscale-User-Login`). BoxPilot believed those headers whenever
Serve proxied its port. Two facts make that weaker than it looks:

- Cookies ignore ports. An app published through Serve on the same hostname
  (`https://box.ts.net:8123`) is sent BoxPilot's session and device cookies, and Serve sends it the
  same address and login headers it sends BoxPilot.
- Anything on the machine can open the loopback port. Eight catalog apps run on the host network
  (Home Assistant and Plex among them); Home Assistant runs community integrations.

Such an app had everything needed to replay the owner's session from loopback with the owner's
address, passing the address binding (ADR-001 addendum, sweep 1), or to complete a Tailscale
sign-in with a captured device cookie.

### Decision

- The web service also listens on `/run/boxpilot-web/serve.sock` (mode 0600, its own runtime
  directory). Only BoxPilot's user and root, which tailscaled runs as, can open it; a container
  cannot, host network or not.
- When Serve proxies to that socket, forwarded headers are believed there and nowhere else. While
  Serve still proxies to the loopback port, that port is believed as before, so an install that has
  not moved keeps its Tailscale sign-in.
- The installer points Serve at the socket when Tailscale accepts `unix:` targets and falls back to
  the port otherwise. Existing installs see a notice on Network → Reach BoxPilot with a button
  (`tailscale.serve.socket`, medium, owner only) that moves Serve and puts it back if Tailscale
  refuses.

### Consequences

- Once moved, a session replayed through loopback carries 127.0.0.1, fails the address binding and
  is ended; a forged Tailscale sign-in has no address to claim.
- Cookies still reach apps on the same hostname. Serving apps on their own hostnames would stop
  that too; it needs Tailscale Services and is not done here.
- Needs a Tailscale release with `unix:` proxy targets. Older ones keep the loopback behaviour and
  the notice stays up.
- Going back to a BoxPilot release from before this one leaves Serve pointing at a socket nothing
  listens on: run `sudo tailscale serve --bg http://127.0.0.1:<port>` first.

## ADR-018: an app's backups deduplicate against each other instead of a full archive a night

**Date:** 2026-10-24 · **Status:** Accepted 2026-12-04, for large apps only (see Decision)

### Context

An application backup is `tar -czf <timestamp>.tar.gz` over the app's project directory, one whole
copy per run. Nightly backups take one, every checkpoint before an update or a settings change takes
another, and housekeeping keeps the newest three of each kind per app.

Measured on a live server on 2026-10-24, 23 apps with data:

```
 7.8G  10  baselinewatch      3.6G   5  plex              21.6M  5  qbittorrent
 3.9G   5  open-webui       857.6M   5  pi-hole            6.6M  5  vaultwarden
                                                          48.4M     boxpilot's own
```

16.5 GB in all; the eighteen other apps hold 12 KB to 216 KB each. Five apps are 99% of it, and
BoxPilot's own database backups — the part needed to rebuild the server — are 48 MB.

BaselineWatch is the clearest case, and it is not the app being wasteful. Its data folder is 1.6 GB:
a 177 MB SQLite index and a 1.4 GB `blobs/` tree, sharded `00`–`ff` by hash. All 4,536 files in it
were hashed: **4,536 distinct digests, no duplicates**. It is a content-addressed store, written
once and appended to, holding the standards corpora themselves so a diff against last year can be
shown. Ten archives of it held roughly 12 GB to represent 1.4 GB of distinct bytes, re-read and
re-compressed every night. Plex and open-webui have the same shape: large, mostly immutable.

This reaches the owner's bill as well as their disk. `backup.cloud.sync` copies and never deletes at
the destination. At about 2.9 GB of new archives a night, an off-box copy grows by roughly 86 GB a
month, nearly all of it bytes already there; on R2's $0.015/GB-month that is around $15/month by the
twelfth month and still climbing, for data that deduplicates to a fraction of it.

restic is already a prerequisite (`prerequisite.restic.install`), already how controller backups are
taken, and the catalog says so in Backrest's own description.

### Proposal

1. **An app's backups become a restic repository**, one snapshot per run, instead of a tarball per
   run. Identical blobs are stored once however many snapshots reference them.
2. **Retention becomes `restic forget --keep-last` plus a prune**, replacing housekeeping's
   count-the-files rule, with checkpoints kept under their own policy as they are now.
3. **`app.backup.verify` becomes `restic check`**, with `--read-data-subset` for a sampled read of
   the packs rather than unpacking an archive to see whether it unpacks.
4. **`app.backup.restore-path` restores one path** from a snapshot instead of extracting it from a
   1.2 GB tarball.
5. **Restores keep reading tarballs** for at least one major version: every archive already on disk,
   and every copy an owner has taken off the server, stays restorable.

### Consequences

- Ten BaselineWatch snapshots cost about 1.4 GB plus each night's new blobs, not 12 GB. The same
  applies to Plex and open-webui, which is most of the 16.5 GB.
- Off-box growth falls to roughly the rate of genuinely new bytes, so the cloud bill stops
  compounding. The owner's lifecycle rule stops being the only thing standing between them and it.
- A restore gains single-file recovery without unpacking a whole archive.
- **A repository is a shared failure mode.** A corrupt tarball costs one night; a corrupt repository
  can cost every snapshot in it. `restic check` on a schedule is the mitigation, and the newest
  backup of each app should stay a plain tarball so there is always one copy that needs nothing but
  `tar`.
- **restic encrypts, and a lost key loses every snapshot.** Today an app archive is readable with
  `tar` alone, on any machine, with no BoxPilot and no key. That is a real property, and this trades
  it for deduplication. The key would have to live beside the other secrets in `/etc/boxpilot/secrets`
  and be part of the recovery kit, or the trade is a bad one.
- Existing archives are not migrated. The repository starts empty and the old files age out under
  the rule they have now.

### Decision needed

Accept 1–5, or accept it only for apps whose data passes a size threshold (the eighteen small apps
gain nothing and would carry the key risk for no reason), or keep tarballs and answer only the
off-box growth with a lifecycle rule at the destination.

### Decision (2026-12-04)

The owner accepted the threshold variant, as recommended in M64:

- **Only an app whose last archive was over 256 MB** moves to a restic repository. On the server
  measured above that is five apps and 99% of the bytes; the eighteen small apps keep tarballs and
  carry no key risk. The test is made at each backup, so an app that grows past it moves then, and
  one that shrinks stays where it is (moving back gains nothing).
- **The newest backup of every app stays a plain tarball** beside the repository, so one copy of
  each app always needs only `tar`. A repository app's older backups are its snapshots.
- **The key** is generated once into `/etc/boxpilot/secrets` (root, 0600), is one more line in the
  printable recovery kit (M61), and is never in BoxPilot's database or a machine snapshot. A server
  restored without the kit restores every app from its newest tarball and says the older snapshots
  need the kit.
- **`restic check` runs weekly** under the restore rehearsal's schedule (M20.3), and a failed check
  is a health alert, as a failed rehearsal is.
- Points 3 to 5 of the proposal stand as written. Existing archives are not migrated.

The work is its own milestone (listed under "Later" in ROADMAP-V2.md), since it changes the backup,
restore, verify, single-path restore and retention paths together and each needs its own tests.

## ADR-019: private apps come from a catalog on the server, and pull with a root-only registry sign-in

**Date:** 2026-11-17 · **Status:** Accepted

### Context

The owner wants to run apps of their own whose source and container images are private (a private
repository, a private package on a registry), managed exactly like catalog apps: install, update,
back up, restore, the sign-in card. BoxPilot could not. The catalog lives in this repository, which
is public, so listing a private app there publishes its name, its image and its settings to
everyone. And the helper held no registry credentials: every pull was anonymous, so a private image
could not be installed at all. Built-in catalog images must stay publicly pullable; that does not
change (`catalog-check-images` still reports a 401 as `MISSING`).

A manifest is not just data. It tells the root helper what to deploy, and it can ask for a writable
host folder up to `/`, Docker's socket, a device or any capability: on this server, root. The
install's tier comes from the risk the manifest declares (`installRiskLookup`), so whoever can add a
manifest decides how hard installing it is.

### Decision

- **A private catalog on the server.** Manifests live in `/var/lib/boxpilot-managed/private-catalog`
  (`BOXPILOT_PRIVATE_CATALOG_DIRECTORY`), root:boxpilot, folder 0750 and files 0640, written only by
  the helper and always as a new file renamed into place. Never under `/var/lib/boxpilot`, which the
  web process can write: a manifest planted there would be deployed by root.
- **Merged in one place.** `createCatalogService` loads it beside the built-in catalog and tags every
  manifest with a `source` (`catalog` or `private`) the file cannot set (the schema refuses unknown
  keys). The web service and the helper both use it, so they list the same apps; `loadCatalog`, and
  every script and catalog test that reads it, still sees the built-in catalog only. A private
  folder's mtime joins the change signature; a server without one reads as "absent", so the catalog
  is not re-parsed on every look.
- **Private rules.** A private app's id starts with `private-`, and no built-in app's does (a test
  holds the catalog to it), so a later release can never take a private app's id and with it its data
  folder and backups. Its image is pinned by digest, as is a sidecar's from the same registry and
  owner: Update offers the catalog's image when it differs from the installed one, so a new digest in
  a replaced manifest is exactly a new version. A private manifest that breaks a rule, or takes a
  built-in id, is listed as a problem named `private/<file>`, and the built-in app wins.
- **Owner-only, high.** `catalog.private.save` and `catalog.private.remove` are high risk and the
  owner's, with the app's id typed. Saving can replace a manifest; removing one is refused while the
  app is installed or its data folder is still there, since every app operation, uninstall included,
  needs the manifest. `registry.signin` is high and the owner's; `registry.signout` is medium and the
  owner's, as removing a credential is; `registry.inspect` lists registries and user names for an
  operator or the owner (ADR-003: it is the root helper's to read).
- **A registry sign-in only the helper's Docker client reads.** The helper keeps a Docker client
  config at `/var/lib/boxpilot-managed/registry-auth/config.json` (`BOXPILOT_REGISTRY_AUTH_DIRECTORY`),
  folder 0700 and file 0600, root's. A sign-in is checked first: `docker login --password-stdin` runs
  with `DOCKER_CONFIG` at a fresh folder inside that one (the daemon makes the call to the registry,
  so the helper's `PrivateNetwork=true` is no obstacle), and only when the registry accepts it is
  that registry's entry copied into the config. The token is not in the credential store
  (`credentials.json`): there, `http.request` and a connector sync can send any credential by name.
- **Only private apps' calls use it.** Every docker and compose call acting on an app whose manifest
  is private carries `DOCKER_CONFIG` pointing at that folder, while one is saved: the pulls that read
  an image's user and the probe that runs it, install, reinstall, update, going back a version, a
  settings change, a compose edit, start, stop and restart, and the restore of a backup. No other
  call does: an expired or revoked token must not break pulls of public catalog images from the same
  registry.

### Consequences

- The owner can add their own apps without publishing anything about them, and they get the whole
  app life cycle the catalog has: Update, checkpoints, backups, restore rehearsals, the sign-in card.
- Adding or replacing a private app is a password and a typed id, because a manifest can make its
  author root. An operator can install one once it is saved, at the tier its manifest declares.
- **Not in machine snapshots.** Private manifests and the registry sign-in are not part of a machine
  snapshot (`machine-snapshot-helper.mjs`). A rebuilt server needs both put back, from the owner's
  own copies, before its private apps can be reinstalled or restored from their backups; until then
  their snapshot entries and backups name an app the catalog does not have.
- **Compose must be installed system-wide.** `DOCKER_CONFIG` also moves where the Docker client
  looks for its plugins, so for a private app's calls a Compose plugin in root's `~/.docker/cli-plugins`
  is not found. A package install is unaffected: Docker's `docker-compose-plugin` (what the Ubuntu
  runbook installs) and Ubuntu's `docker-compose-v2` both put it in `/usr/libexec/docker/cli-plugins`.
- **The token is never readable by the web process**, by a job record, or by anything BoxPilot shows:
  it arrives as a staged secret, goes to `docker login` on stdin, and is kept in a file only root
  can open. Listing shows registries and user names.
- A Docker client set up with a system credential helper (`pass`, `secretservice`) would keep the
  token there; the check seeds its folder so the client keeps it in the file, and a sign-in that
  leaves nothing usable in the file is refused rather than half kept.
- Viewers see private apps' manifests through `/catalog`, as they see catalog apps'. A manifest
  holds no secrets; an app's secrets are settings entered at install and kept in its `.env`.

## ADR-020: a recovery-code session sets a new password with a second code; an authenticator app guards the password path only

**Date:** 2026-12-04 · **Status:** Accepted · **Settles:** the recovery-code question M57.2 left open

### Context

A recovery code signed the owner in, and then left them stuck: changing the password in Settings
asks for the old one, which is the thing they had forgotten. The only way on was the server's
console (`boxpilot-owner.mjs reset-password`). The audit ledger of 2026-11-04 offered two designs:
(A) a session opened with a recovery code may set a password without the old one for ten minutes,
or (B) a second recovery code of the same account is the proof. Under A a stolen session cookie
(or an unlocked browser) is enough to take the account for ten minutes; under B the attacker also
needs a second code, which is only on the owner's paper or in their password manager.

Separately, M19.2 asked for a second step on the password path. Passkeys already are two factors
(the device and its unlock), and recovery codes are a deliberate way around a lost factor.

### Decision

- **B.** `POST /auth/password/recover` sets a new password only from a session whose `method` is
  `recovery-code`, with a second, different, unused recovery code of the same account. The new
  password is checked against the password rule before the code is spent, so a refused password
  costs nothing. Another account's code is refused and stays unspent. Afterwards the password
  throttles for that account are cleared, so the new password works at once, and the change is
  audited as `auth.password.reset-with-recovery-code`. Failures go through their own throttle (10
  failures per account and caller).
- **The console keeps the last word.** `reset-password` stays for when no codes are left, and
  `remove-authenticator <user name>` removes a lost authenticator app, both as root on the server.
- **An authenticator app (TOTP, RFC 6238) is asked for after the right password, and only then.**
  SHA-1, 6 digits, 30-second steps, one step either side; a code is good once (`last_step` is moved
  forward in one UPDATE, so two requests with the same code cannot both pass). A wrong code is
  counted on its own throttle (5 per account and caller, 50 per account across callers), since a
  right password clears the password throttle, and sends a high-priority notice at most once an
  hour. Passkey, identity-provider and recovery-code sign-ins are not asked for it, and neither is
  elevation (a password re-entered within a signed-in session).
- **Adding one needs the password and a code from the app** within 15 minutes of the key being
  shown; removing one needs the password.

### Consequences

- A forgotten password no longer needs the console while the owner has two recovery codes left.
- The TOTP key is kept in the database as it is, since checking a code needs the key itself. A
  database backup holds it, beside the password hashes it already holds; anyone with that file can
  make codes, and still needs the password.
- Losing the phone with the authenticator on it is a recovery-code or passkey sign-in, then
  "Remove the authenticator app" in Settings, or the console command.

## ADR-021: the audit of the owner's Cloudflare account and GitHub repositories reads only, and only the owner sees it

**Date:** 2026-12-20 · **Status:** Accepted · **Settles:** how BoxPilot watches what could affect it from outside the box (M117)

### Context

The owner wanted BoxPilot to audit their Cloudflare account and their repositories on a schedule,
keep track of the Workers, tunnels and tokens, and hand the results to the agents to suggest fixes,
without anyone who gets into BoxPilot gaining control of either account through it. BoxPilot already
holds a Cloudflare token that can change the tunnel and DNS (ADR-011), and `http.request` can send
any credential that is not managed to any address (ADR-019). Porchlight, the owner's separate
auditing tool, has the checks but writes to Cloudflare as well as reading.

### Decision

- **A package, not a page.** The checks live in `packages/audit`, which imports nothing from
  BoxPilot and runs as a command line on Linux, macOS and Windows. BoxPilot is its first host.
- **Two new tokens, read-only, kept apart.** `audit-cloudflare-token` and `audit-github-token` are
  root-only credentials, and managed: `http.request`, `credentials.set` and `credentials.remove`
  refuse them, so no app, agent or flow can send them anywhere. The existing Cloudflare token is not
  used for the audit.
- **Reading is enforced in code, not only by the token.** The client sends GET and nothing else,
  only to paths on a fixed list per API, never follows a redirect, and scrubs its token from every
  message. Saving a token (`audit.connect`, high, owner) checks it first and refuses one that can
  write: a Cloudflare token with any Edit or Write permission, or a classic GitHub token with a scope
  that can write. The token saved before stays when the check fails.
- **Runs belong to the root helper.** The web service keeps the cadence (6 hours to a week) and
  starts a run through an internal read-only operation; the root task reads the tokens, calls the
  APIs and returns results it has checked hold neither token. The web service never holds a token.
- **The results are the owner's.** The routes (`/api/v1/account-audit`) and the agents' tool
  (`audit.findings`) are owner only. New high or critical findings are one notice.
- **The agents read; they do not act.** `audit.findings` is data, boxed as untrusted like every
  tool's output. The Audit Advisor template ranks the fixes and can neither act nor propose: every
  fix is a change the owner makes on Cloudflare's or GitHub's own page.

### Consequences

- Someone signed in to BoxPilot as the owner reads the whole map: domains, DNS records and their
  addresses, Workers, tunnels, token names and expiry dates, repositories, and each alert's type and
  place (never a secret's value). They cannot use the tokens, which no route returns and no
  operation can send.
- Someone with root on the server can read the two tokens and, with them, read the account and the
  repositories until the tokens expire. Narrow permissions, an end date, an address filter on the
  Cloudflare token and a fine-grained GitHub token limited to chosen repositories bound that.
- A fine-grained GitHub token's permissions cannot be read back by the token itself, so for those
  the audit takes the owner's word and says so.

**Addendum (unreleased): a leaked Google API key is checked with Google, which needs its value.**
The audit read where a committed secret was found, never what it was. That cannot say whether a key
is the owner's: 16 of the first run's 17 "Google API keys" were example values copied with a
scanner's config, and one was YouTube's public key, and only Google can tell those from a live key
of the owner's. So:

- A third root-only, managed credential, `audit-google-account`: a Google Cloud service account's
  JSON key, saved through `audit.connect` like the tokens. The owner gives that account the
  **API Keys Viewer** role on the projects to check, and nothing else.
- When it is saved, and only for alerts GitHub types as a Google API key, the root task asks GitHub
  for that one alert's value and sends it to Google's `keys:lookupKey`, the issuer's own "which
  project is this key in" lookup. Google answers one of three things: the project it is in (the
  owner's), that it is not a Google key at all, or that it is in a project this account cannot see.
- The value lives in the task's memory for that one request. It is never written to the snapshot,
  the results, the request log (the query is logged as `keyString=[hidden]`) or a message, and the
  task refuses its own answer if any looked-up value appears in it, as it does for the tokens.
- The key is never used to call anything. Asking its issuer which project holds it is not using it.
- The account signs in with a short-lived, read-only OAuth token (`cloud-platform.read-only`).
  Getting that token is the one POST in the package, to Google's fixed token address; the reads
  stay GET-only.

Consequences: root on the server can now read the service account's key, and with it list the API
keys (and their values) in the projects it was given. The API Keys Viewer role cannot create, change
or delete a key. "Not in a project this account can see" is not proof a key is someone else's if the
owner left a project out, and the finding says which projects to grant. Other issuers (AWS,
Cloudflare, GitHub) can be added the same way, each with its own read-only credential.

**Addendum (unreleased): the same tokens say what waits to be updated, which needs three more GitHub permissions.**
The owner wants to see in one place whether their repositories and websites are up to date. The audit
token could read Dependabot's alerts, but not its pull requests, whether anything looks for new
versions, or what is live. So:

- The tokens are the audit's, with more read permissions: GitHub **Contents**, **Pull requests** and
  **Actions**, and Cloudflare **Cloudflare Pages** where a site is on Pages. A token without them keeps
  working for the audit; Updates names what it may not read.
- It is a read of its own (`audit.updates.collect`, a root task, internal and owner only) every six
  hours, because it is made more often than the audit and answers another question. The Audit's switch
  turns both off.
- The rows are in the owner's answer of `/api/v1/updates/overview` only. Another role is not told that
  they exist.
- **BoxPilot gets no token that can write to GitHub.** (Changed by ADR-024: the owner can add a second
  token for it, and by ADR-025 one for Cloudflare. The audit's own tokens still only read.) What a repository needs (`dependabot.yml`, the
  workflow that merges patch releases) is shown as text, with a link to GitHub's own page for a new
  file, or as a script the owner runs with their own sign-in. Each ends in a pull request.
- Merging by itself is offered only where a check has to pass first. GitHub does it, not BoxPilot.

Consequences: Contents · Read lets the token read the source of every repository it was given,
private ones too, so root on the server could. The path list allows the list of files, a branch's
newest commit, the commit of a leaked key and `.github/dependabot.yml`, and no other file. Whoever
wants less gives the token only some repositories. The exact names of a repository's folders are
stored with the result (the folders that hold a package list), and nothing else of its contents.

---

## ADR-022: small updates install themselves in a nightly window, one at a time, in the owner's name

**Date:** 2026-12-23 · **Status:** Accepted · **Settles:** which updates run without anybody pressing a button, and what stops them

### Context

The owner wanted everything on the server kept up to date without lag, on a schedule, with checks
and nothing disrupted. A schedule per app and Ubuntu's own nightly security updates existed; Node.js,
the command-line tools and most apps waited for a person. Schedules also start at their minute
whatever else is running, and each one says by itself how it went.

### Decision

- **One window, off until the owner turns it on.** 04:30 to 06:30 by default, after BoxPilot's own
  03:00 backup. Turning it on is the approval: each update is an ordinary registry operation, staged
  and approved in that owner's name. When that account is no longer an owner, or approvals are set to
  always ask for the password, nothing starts and the page says so.
- **Small means patch.** Ubuntu's security updates; the newest Node.js of each line already there;
  patch releases of apps, npm packages, Composer and pipx tools. An app's patch counts only when
  every image it moves is a patch, read from the tags; tags that do not say are not guessed at. What
  waits for the owner carries the reason: bigger steps, Docker Engine (it restarts every app),
  BoxPilot itself, apps devices depend on for DNS or people for the way in, a stopped app.
- **A release from npm or PyPI settles for three days first,** counted from when BoxPilot first saw
  it. Both have handed out stolen releases that were taken back within that time.
- **One at a time, and never beside other work.** Before each update the window reads what is behind
  again and checks for a running job, a flow, an approval somebody has open, a root task, BoxPilot's
  own upgrade or restart, and Ubuntu's nightly run. A question that could not be answered counts as
  busy. It looks once more between staging and approving, and steps back if a person was faster.
- **Nothing is cut short.** An update starts only if its kind's time still fits before the window
  ends. BoxPilot's own Node.js is last, because BoxPilot restarts for it.
- **The way back is the operation's own.** Apps are backed up first and return to the image before,
  a tool or Node.js returns to the release before. Ubuntu's packages have no way back, as when a
  person installs them. A version that did not hold twice, or a Node.js that was put back once, is
  left to the owner. Two failures end the night.
- **Not while the server is unwell:** a full system disk, a read-only or missing drive, or running on
  battery, as the health checks last read them.
- **One message a night,** and only when something was updated, failed or could not start.
- **Where a night stands is in the database,** because updates restart BoxPilot. The state is one
  setting of fourteen nights, not a table.
- **Repositories are GitHub's to merge.** BoxPilot has no token that can write there. (Changed by
  ADR-024: with the owner's second token the window can take patch updates there, when that kind is
  ticked. It is not ticked by default.)

### Consequences

- Someone who can sign in as the owner can turn on nightly changes; they could already start each one.
- A minor release that fixes a security hole in an app waits for the owner, because an image's tag
  does not say what it fixes.
- An app whose tags carry no version is never updated by the window.
- The flows and schedules stay as they are; a row one of them already takes says so.

## ADR-023: newer app images reach a server between BoxPilot releases, as a list that can only move images

**Date:** 2026-12-23 · **Status:** Accepted · **Settles:** how an app's new version gets to a server before BoxPilot's next release, and what is trusted for it

### Context

A manifest ships inside a BoxPilot release. So a new version of an app reached a server after a
catalog change on `main`, a release of BoxPilot, and that release's installation: the longest wait
of anything on the Updates page, and for a change of one line. ADR-016 pins every image by digest,
which makes that line enough to say exactly what would run.

### Decision

- **`main` publishes its pins.** The Catalog pins workflow writes one file, `catalog-pins.json`, to
  the branch `catalog-pins`: each app's image, version and sidecar images. It runs when the catalog
  or the version changes on `main`, and once a day. An image that is new in the list passes the image
  check first; when one fails, nothing is published.
- **The list can move an image and nothing else.** Each entry carries a hash of the rest of the
  manifest it was made from. A server uses the entry only where that is the manifest its own release
  brought. An app whose ports, folders or settings changed too waits for BoxPilot's update, and its
  row says so.
- **Same publisher, always a digest.** The server compares the image's repository with its own
  manifest's and refuses another, whatever the hash says. A reference without a digest makes the
  whole list unreadable.
- **The root helper's side reads it.** A root task fetches one fixed address, checks the list and
  stores it as root. The web service says when to look and can hand over nothing. Both processes lay
  the list over the catalog in one place, the catalog service.
- **Never backwards.** A list older than the one kept is refused, one made for an older BoxPilot than
  the one installed is ignored, and one dated in the future is refused.
- **With a release key set, only that key's list.** The signature is over the list's exact text in a
  namespace of its own (`boxpilot-catalog`), so one made for a release or a tag does not count. An
  unsigned list is then held back and the page says why.
- **Nothing updates by itself because of the list.** It changes what is offered. A person, a schedule
  or the update window (ADR-022) still does the update, with its backup and its way back. `app.update`
  takes the image that was shown, and refuses when the catalog has moved on since.
- **A failed read shows.** While the list cannot be read, or was last published more than three days
  ago, the page has a row for it, so the header does not say that everything is up to date.

### Consequences

- Without a release key, whoever controls the GitHub repository can offer another build of an app
  between releases, from the same image repository. Until now they needed a release for that.
- A catalog change to an image counts as published once it is on `main`: its review is the pull
  request's.
- The list carries what `main` pins and looks for nothing itself. The Catalog updates workflow does
  the looking, once a day, in two pull requests that a person merges. The owner's own images move to
  their newest release. Images other publishers own, databases and other sidecars included, move only
  to a newer patch release: the same first two version numbers, the same tag style (`-alpine` stays
  `-alpine`), and an image with the same platforms, user, exposed ports, volumes and healthcheck. An
  image whose shape changed, and every newer minor or major version, is listed there and moved by
  hand. The numbers are read by position, so a project that numbers by date moves within its month.
  PostgreSQL is the one exception: its second number is its bug-fix release (16.15 to 16.16, same data
  directory), so it moves inside its major version. The owner decided that on 2026-12-23.
- Suwayomi's publisher gives preview builds version tags like a release's (2.3.2333 was one). The
  daily check follows it only to the version its tag `stable` names.
- **An installed app never goes back a version.** The catalog can: on 2026-12-23 Mumble went from the
  1.6 alpha to 1.5.939, which exits with a database error on data that 1.6.870 wrote (tried with both
  images). A server can also be past its catalog when the list it updated from cannot be read any
  more. The helper then keeps the app's own image through an update, a settings change and an install
  over kept data, and Updates names the row as held. It applies to the app's own image, where both
  tags hold comparable versions, and not to a private app, which runs what its owner saved.
- BoxPilot 1.271.0 does not have that rule and would offer Mumble 1.5.939 to a server on 1.6. The
  manifest's note changed together with the image, so the settings hash holds it back there until
  BoxPilot is updated.
- A tag that holds no version (a bare date, one number, a digest alone) is named there as not
  followed. A registry that refuses is asked no further in that run: what was read still moves, and
  the run fails with the rest named.
- BoxPilot asks GitHub for one more file every hour. The request names no app and no server.

## ADR-024: BoxPilot updates the owner's repositories with a second token, and one button starts all that waits

**Date:** 2026-12-30 · **Status:** Accepted · **Settles:** whether BoxPilot may change anything on GitHub, and what "Update everything" may start · **Amends:** ADR-021 (addendum on Updates) and ADR-022 (last point of its decision)

### Context

Updates listed what was behind, and then sent the owner elsewhere for most of it: "Update its
repository" opened GitHub, a security alert was a count with a link, and failed checks were a
sentence. The owner asked for one button that updates everything and one that checks everything,
without help from anybody. ADR-021 and ADR-022 had kept BoxPilot from writing to GitHub at all.

### Decision

- **A second token, off until the owner saves one.** It is fine-grained, for the repositories the
  owner picks, with write access to Contents, Pull requests, Actions and Workflows. The page links to
  GitHub's form with these filled in. The audit's token stays read-only and is still refused when it
  can write. A classic token is refused, because it cannot be limited to a few repositories.
- **Saving it is high risk, using it is medium, and both are the owner's.** The root helper keeps it
  with the other credentials. The web service learns whether it is there, never its value. An agent
  can propose one of these operations. It is medium risk, so a person approves each one (ADR-001),
  whatever the agent was granted.
- **One client writes, and it can do six things:** merge a Dependabot pull request, comment to
  Dependabot (rebase, or ignore a version), run failed checks again, and, for `dependabot.yml` alone,
  make a branch, write the file and open the pull request (`server/repository-writer.mjs`).
- **Only Dependabot's pull requests are merged:** opened by Dependabot, from a branch of the same
  repository, against its default branch, with every commit written by Dependabot and signed by GitHub.
  One that somebody added a commit to is left to the owner. The merge names the commit that was
  checked, so a commit pushed in between is not merged.
- **Checks decide.** An update is merged once its checks pass. Failed checks are run again once, and
  a second failure is shown with a link to it. Where nothing tests a repository, the owner ticks each
  update. BoxPilot does not get round a branch rule.
- **"Update everything" is a choice, then a run on the server.** The sheet lists all that waits with
  what each does. Major versions and untested updates are not ticked. The press approves each update
  in the owner's name, as the window does (ADR-022), and each is an ordinary recorded job. On the
  server they go one at a time. High-risk updates (BoxPilot itself) stay apart with their password.
- **A row's Update starts the operation the server named for it.** The page holds no list of its own
  of what updates what.
- **The nightly window can take repositories too:** patch releases whose checks pass, only when the
  owner ticks that kind.

### Consequences

- Root on this server can change the code in every repository the token was given, and through a
  workflow whatever that repository deploys. Whoever wants less gives it fewer repositories, or no
  token: everything else on the page works without it.
- A merge can put a website live. The sheet names the websites built from a repository.
- Each update is tested alone, against the default branch as it was. Two that pass apart can fail
  together. When GitHub reports a conflict BoxPilot asks Dependabot to rebase and waits for new checks.
- Turning on Dependabot security updates needs Administration, which could also delete a repository.
  BoxPilot does not ask for it: an alert that needs that setting links to GitHub's page for it.
- Merging waits for checks, so a run can take hours. It stops after six, and says what is left.

**Addendum (2026-12-30): two things this record left to the owner now have a button.** BoxPilot turns on
security updates with a token given for one run (ADR-025). The writer can also start a deploy workflow
of the default branch or run it again, read a failed job's log, and ask Dependabot to recreate a pull
request whose commits GitHub shows as unsigned. An update whose failing check fails on the default
branch too can be merged by the owner's own press on that update. The root task looks at the default
branch again before it does. The nightly window never does it.

---

## ADR-025: BoxPilot deploys websites with a Cloudflare token of its own, and turns on security updates with a token it does not keep

**Date:** 2026-12-30 · **Status:** Accepted · **Settles:** whether BoxPilot may change anything at Cloudflare, and how it changes a repository's settings · **Amends:** ADR-021 (its tokens only read) and ADR-024 (its last consequence but one)

### Context

After ADR-024 the Updates page still had rows it could not act on:

- A website whose newest commit is not live. Cloudflare can build it, and BoxPilot could only read.
- A website that was deployed from a computer. Cloudflare then knows no repository for it, so nothing
  could be compared, and the row said that it could not be checked.
- A security alert with a fix, in a repository where GitHub's security updates are off. GitHub's
  switch for new repositories leaves the existing ones as they are.

The owner asked for each of these to be fixed from BoxPilot, and for exact steps where it cannot be.

### Decision

- **A second Cloudflare token, off until the owner saves one** (`cloudflare-updates-token`). It needs
  Workers Scripts · Read, Workers Builds Configuration · Edit and Cloudflare Pages · Edit. It has to be
  a token of the user: Cloudflare does not take one of the account for builds. The Audit's token
  stays read-only.
- **One client writes at Cloudflare, and it can do three things** (`server/website-deployer.mjs`):
  build the newest commit of a connected Worker, deploy a Pages project's production branch, and
  connect a Worker to its repository. It uploads no code, deletes nothing and changes no domain.
- **Deploying is medium, connecting is high with a typed word, and both are the owner's.** Once a
  Worker is connected, whoever can push to the repository changes what is live.
- **A Worker is connected only to a repository that is the owner's and that names this Worker** in its
  Cloudflare config. The build and deploy commands come from two lists in the code, never from the
  repository. Previews of other branches are left off. Nothing is ticked, and a repository with a
  deploy script of its own is pointed out, because the script may add something Cloudflare does not have.
- **A website with a deploy workflow is deployed by that workflow**, with the GitHub token of ADR-024.
  Only a workflow whose file is named deploy can be started, and never one named release.
- **Which repository a website is built from is worked out, then asked.** BoxPilot reads the Workers
  named in `wrangler` and `cloudflare.config` files, per folder. A name found in another file is only
  suggested. The owner's choice wins, and can be "none".
- **Security updates are turned on with a token for one run.** GitHub asks for Administration, which
  could also delete the repository. So the token is a parameter of the job, marked secret: it is not
  written to the job's record, the log or the credential store. The client
  (`server/repository-settings.mjs`) has the two switches, on only. The page names GitHub's own
  **Enable all** first, because that takes no token.
- **"On" is what GitHub answers when it is read again**, not that it accepted the request.
- **BoxPilot says when a website or a domain looks unused, and removes neither.** A website that does
  not answer gets the steps to deploy it again or to delete it at Cloudflare, and can be left out of
  the list. A domain that serves no website is listed under Websites.

### Consequences

- Root on this server can put a website's older or newer commit live at Cloudflare, for every account
  the token was given. Whoever wants less saves no token, and the page then gives the steps instead.
- The audit reads more files of a repository than before: the Cloudflare config files and the names of
  the deploy workflows and scripts.
- Cloudflare cannot build a website that needs a file or a passcode from the owner's computer. BoxPilot
  compares it with its repository and names the script to run.
- A build that fails changes nothing: the version that was live stays live.

## ADR-026: The owner limits how many app backups are kept, and a size only warns

**Date:** 2026-12-30 · **Status:** Accepted · **Settles:** whether BoxPilot may delete from the backup drive · **Amends:** the rule that the copy to the backup drive never deletes

### Context

Each app kept its newest five backups on this server, a number nobody could change. The nightly copy
to the backup drive deleted nothing, so every backup ever made stayed there. On the owner's drive that
was 650 GB of app backups, growing by about 10 GB a day, on a drive that would have been full in 12
days. Deleting by hand did not hold: a backup that is still on this server is copied again the next night.

The owner asked for a limit on how many backups an app has, a soft size limit, a warning, and an easy
way to delete the oldest.

### Decision

- **Two numbers, for all apps or for one**: how many backups stay on this server (3 to 30, 5 until it is
  set) and how many on the backup drive (3 to 1,000, or all of them, which is the default). An update of
  BoxPilot alone deletes nothing from a drive.
- **The size only warns.** An app over it is marked on the Backups page and listed in Repair. A size
  that deleted would remove more backups the larger an app grew, without anyone choosing it.
- **Repair also warns when the drive will be full within 30 days**, from what the last two weeks added.
  It reads the last measurement, because asking the drive would wake it for every scan.
- **What goes is shown first.** The page lists the number, the dates and the room per app before a limit
  is saved. Deleting the oldest sends the names of the backups shown, and the job deletes no other.
- **Some always stay**, whatever is set (`planBackups` in `server/backup-limits.mjs`): the newest three
  of each kind, one that a machine snapshot on this server or one of the drive's newest three restores
  from, one that is still on this server while the drive is cleaned, one that another server made, and
  one named for a time still to come.
- **When something cannot be read, nothing is deleted**: a snapshot, a backup's record, the limits file,
  or this server's own id.
- **Both changes are medium and the owner's.** An operator sees the room and the limits.
- **The limits are held after each copy to the drive**, in the same job. A failed copy deletes nothing,
  and a deletion that fails does not fail the copy; the job's log says it.

### Consequences

- A limit on the drive makes its older backups go every night without asking again. That is what the
  owner approves when the limit is saved.
- Backups taken before a change are counted apart from the others, so an app can have twice the number.
- An older machine snapshot on the drive may name a backup that is gone. It restores the app's settings
  then, without its data.
- The copies to another machine and to the cloud still delete nothing. They have no limit yet.

---

## ADR-027: Files on a drive are deleted through a trash on that drive

**Date:** 2026-12-30 · **Status:** Accepted · **Settles:** how BoxPilot deletes files and folders the owner no longer needs

### Context

The backup drive also holds the owner's own files, and BoxPilot had no way to look at them. Freeing
room meant opening the drive on another computer or using a shell. The owner asked to open a drive in
BoxPilot and remove files and folders there.

Deleting runs as root, on drives where other programs and other computers write at the same time. A
folder can become a link between a check and the deletion, and a drive can be unplugged, which leaves an
ordinary folder of the system disk at the same path.

### Decision

- **Storage opens a drive or a network share** that BoxPilot mounts, shows a folder's items with the
  largest first, and deletes the ticked ones. An operator can look. Only the owner can delete.
- **Deleting is two operations.** `storage.files.trash` (medium) moves the items to `.boxpilot-trash` at
  the top of the same drive, with a record of where each was. `storage.files.restore` (low) moves them
  back. `storage.files.trash.empty` (high, with the drive's name typed) deletes them for good. Only the
  third frees room, and the page says so.
- **The approval shows each item and its size**, measured again just before. Emptying sends the ids of
  the items shown, and the job deletes no others.
- **Sizes have a time limit**: 20 seconds for a folder, 2 minutes on request. An item that was not
  finished is shown as "more than" what was counted. The reads run in a process of their own, because a
  network drive that stops answering would block the root helper.
- **Every step starts from the open drive** (`server/drive-files.mjs`). The job opens the drive's top
  folder once and checks it against the mount table. From there it goes down one folder at a time with
  `O_NOFOLLOW`, through the folder it already holds open, and each folder must belong to the same mount.
  A link is moved or deleted as a link. When the drive goes away, the job stops.
- **What stays**, with the reason beside it: a folder that an installed app, a container or a VM uses,
  with everything in it and every folder above it; a folder shared over Samba or NFS and the folders
  above it; a mount point; BoxPilot's own records; and `boxpilot-local-mirror`, for which the page opens
  Backups. A drive that is part of the system disk is refused.
- **When BoxPilot cannot tell which folders are in use, nothing is deleted**: Docker or the app list
  not answering is a reason to refuse.

### Consequences

- Files inside an app's folder, such as a film in Jellyfin's library, cannot be deleted here. The app
  itself or the drive's share is the way to do that.
- A full drive needs the trash emptied before it has more room. Nothing empties the trash by itself.
- On a completely full drive the move to the trash can fail, because it writes a small record. The error
  says to empty the trash first.
- An item that is partly deleted, because emptying was interrupted, cannot be put back.
- Drives that BoxPilot did not mount are not listed.
