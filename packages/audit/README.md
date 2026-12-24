# @boxpilot/audit

A read-only audit of a Cloudflare account and GitHub repositories. It reads with two tokens that
can only read, runs plain-code checks over what it read, and says what to fix, each with the steps
and the dashboard page where the change is made. It changes nothing: the HTTP client it uses sends
GET and nothing else, only to paths on a fixed list, and never follows a redirect.

BoxPilot's **Audit** page is its first host (ADR-021, M117). The command line runs it on its own, on
Linux, macOS and Windows, with Node 24 or later and no dependencies.

It imports nothing from BoxPilot.

## What it checks

**Cloudflare**, per domain: SSL/TLS mode, minimum TLS version, Always Use HTTPS, HSTS, TLS 1.3,
automatic HTTPS rewrites, DNSSEC, the AI-crawler settings (training crawlers, AI Labyrinth, managed
robots.txt, Bot Fight Mode), SPF and DMARC, a DNS-only record that gives away a proxied name's
origin, private addresses in public DNS, custom WAF rules that skip protections for a whole host,
and redirect rules. Per account: each Worker and how it is reached (custom domains, routes,
workers.dev), Workers attached to a domain but missing, tunnels that are down or unused, and the API
tokens (expired, unused, able to write with no expiry or address limit). Its own token: that it is
active, when it expires, and that it cannot write.

**GitHub**, per repository: Dependabot alerts on, secret scanning and push protection on, each open
Dependabot alert with the version that fixes it, each open secret-scanning alert (its type and where;
never the secret), and each open code-scanning alert. A secret alert is read once more for the
files it was found in and who made that commit: one found only in a scanner's ignore list, in tests
or fixtures, in examples or in vendored code, or added by someone other than you in your own
repository, is called "probably not a live key" (low, with how to close it) unless GitHub found it
still working. A private repository's commit author needs Contents read; without it only the files
count there. Its own token: classic tokens with a scope that
can write are called critical; fine-grained tokens are taken at their word, since GitHub does not
tell a token its own permissions.

## The tokens

**Cloudflare**: a Custom Token at <https://dash.cloudflare.com/profile/api-tokens> (Create Token, then
Create Custom Token), every permission **Read**:

- Account · Account Settings, Workers Scripts, Cloudflare Tunnel, Account API Tokens
- Zone · Zone, Zone Settings, DNS, Zone WAF, Single Redirect, Bot Management, Workers Routes
- User · API Tokens
- Account · Cloudflare Pages, only for `runUpdates` and only if a site is on Pages

Limit it to the address it runs from (Client IP Address Filtering) and give it an end date (TTL).

**GitHub**: a fine-grained token at <https://github.com/settings/personal-access-tokens/new>, with an
expiration, the repositories to audit, and **Read** on Administration, Dependabot alerts, Secret
scanning alerts and Code scanning alerts (Metadata is always on), and for `runUpdates` also Contents,
Pull requests and Actions. Leave every other permission at No access. Contents could read every file;
the client's list of paths allows only the list of files, a branch's newest commit, a leaked key's
commit and `.github/dependabot.yml`.

**Google Cloud** (optional, needs the GitHub token): a service account whose only role is **API Keys
Viewer**, on every project that has API keys. Make it at
<https://console.cloud.google.com/iam-admin/serviceaccounts>, grant the role at
<https://console.cloud.google.com/iam-admin/iam> (or for every project at once in Cloud Shell, with
`gcloud projects add-iam-policy-binding <project> --member=serviceAccount:<email>
--role=roles/serviceusage.apiKeysViewer`), turn on the API Keys API in the service account's own
project, and make a JSON key on its Keys tab. With it, each open alert GitHub types as a Google API
key is read once with its value, and the value is sent to Google's `keys:lookupKey`, which says one
of three things: the key is in one of your projects (critical, with that project's credentials page),
it is a real key in a project the account cannot see (someone else's), or it is not a Google key at
all. The value is never kept, logged or written to the results. See ADR-021's addendum in
`docs/DECISIONS.md`.

`boxpilot-audit --permissions` prints the lists with their pages.

## The command line

Tokens come from the environment or a file, never from an argument, where other users of the
machine could read them in the process list.

```sh
# Linux and macOS
export BOXPILOT_AUDIT_CLOUDFLARE_TOKEN=…   # or --cloudflare-token-file ~/.config/audit/cloudflare
# optional: export BOXPILOT_AUDIT_GOOGLE_KEY_FILE=~/.config/audit/google.json (or --google-key-file)
export BOXPILOT_AUDIT_GITHUB_TOKEN=…       # or --github-token-file ~/.config/audit/github
node packages/audit/src/cli.mjs                         # Markdown on the screen
node packages/audit/src/cli.mjs --html --out audit.html # one page to open in a browser
node packages/audit/src/cli.mjs --json --out run.json   # the whole run, for next time
node packages/audit/src/cli.mjs --previous run.json     # what is new and what was fixed since
node packages/audit/src/cli.mjs --repos owner/one,owner/two
```

```powershell
# Windows (PowerShell)
$env:BOXPILOT_AUDIT_GITHUB_TOKEN = Get-Content "$HOME\.config\audit\github" -Raw
node packages\audit\src\cli.mjs --out audit.md
node packages\audit\src\cli.mjs --html --out audit.html
```

The HTML page is one file with nothing loaded from elsewhere: findings with the same problem share a
card, each fix lists the pages to open in order (for a leaked key, where it is rotated, then the
alert to close), and the boxes ticked off are kept in that browser only. The Markdown is the same
findings one per entry, which is what BoxPilot's agents read.

`--out` writes the file readable by its owner only where the system has such permissions. The exit
code is 0 when nothing high or critical is open, 1 when something is, and 2 when a source could not
be read at all.

## What it holds and what it gives away

A run holds the tokens only in memory, and its output never contains them (the BoxPilot task that
runs it refuses to return output that does). The output does map the account: every domain, DNS
record, Worker, tunnel, token name and expiry, repository and alert. Keep reports where the
account's own owner would keep them.
