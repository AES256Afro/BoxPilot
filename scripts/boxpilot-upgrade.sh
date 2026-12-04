#!/bin/sh
# Upgrade (or first-install the code for) a native BoxPilot deployment under /opt/boxpilot.
#
#   sudo sh scripts/boxpilot-upgrade.sh [git-ref]        # default: main
#   curl -fsSL https://raw.githubusercontent.com/AES256Afro/BoxPilot/main/scripts/boxpilot-upgrade.sh | sudo sh -s -- v1.240.0
#
# What it does:
#   0. Holds /run/boxpilot-upgrade.lock for the whole run: a second upgrade started meanwhile refuses
#      and says which one to wait for; staging trees earlier runs left unfinished are removed
#   1. Downloads the ref as a tarball from GitHub into /opt/boxpilot.staging.<stamp> (removed again
#      if the build fails or a signal stops the run before the service is). When the owner has set a
#      release key (/var/lib/boxpilot-managed/release-signers, System page), it fetches the release tag with
#      git instead, refuses unless `git verify-tag` says that key signed it, and builds that commit.
#      A release tag's prebuilt tree (boxpilot-<version>.tar.gz on the GitHub Release, M62) is used
#      instead when it matches its checksum, the release and the reviewed commit, and, with a release
#      key set, carries that key's signature; otherwise the ref is built from source. BOXPILOT_PREBUILT=0
#      always builds from source; BOXPILOT_PREBUILT_FROM=<folder> reads the prebuilt files from a folder
#   2. npm ci, npm run build, npm prune --omit=dev in the staging directory (not for a prebuilt tree)
#   3. Copies the database the running version wrote (VACUUM INTO, integrity-checked, the live
#      file's owner and mode) to /var/lib/boxpilot/boxpilot-rollback-<old version>-<stamp>.sqlite3,
#      and refuses to go on if that copy cannot be made
#   4. Swaps /opt/boxpilot atomically (previous tree kept as /opt/boxpilot.prev.<stamp>)
#   5. Installs any changed deploy/*.service and *.timer units (old copies kept as *.pre-<stamp>)
#   6. Moves a backup destination still mounted at /mnt/boxpilot-backup to /mnt/boxpilot/backup
#      (one fstab entry, saved first as /etc/fstab.boxpilot-<stamp>; see scripts/boxpilot-backup-mount-move.mjs)
#   7. daemon-reload, restarts boxpilot-helper and boxpilot, and checks /api/v1/health reports the new version
#      (on the port /etc/boxpilot/boxpilot.env gives the service; BOXPILOT_HEALTH_URL overrides it)
#   8. Rolls the directory swap, the units and that move back and restarts the old tree if the health check
#      fails (or a signal stops the run once the service is down, or the terminal or pipe its output
#      goes to is gone), names the database copy that matches the old tree, and says whether the old
#      version answers its health check again and whether its helper is up
#
# It does not touch /etc/boxpilot, systemd drop-ins, or the owner account. In /var/lib/boxpilot it only
# adds the database copy: it never changes the database itself, and never deletes a copy (the System
# page's housekeeping lets the owner choose which old copies go).
set -eu
# sudo keeps the caller's umask: a strict one would make /opt and node_modules unreadable to the service user.
umask 022

REPO="${BOXPILOT_REPO:-AES256Afro/BoxPilot}"
REF="${1:-main}"
INSTALL_DIR="${BOXPILOT_INSTALL_DIR:-/opt/boxpilot}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
STAGING="${INSTALL_DIR}.staging.${STAMP}"
PREVIOUS="${INSTALL_DIR}.prev.${STAMP}"
KEEP_PREVIOUS="${BOXPILOT_KEEP_PREVIOUS:-2}"

# Output is best effort. Whoever started the upgrade may be gone (an SSH session that dropped, a
# `| tee` that was stopped): a line that cannot be written must not end a step, least of all the
# rollback, which once died on its own first line and left both services stopped. A dead pipe
# still raises SIGPIPE, which the traps below turn into a rollback while one is needed.
log() { printf '[boxpilot-upgrade] %s\n' "$*" 2>/dev/null || true; }
fail() { printf '[boxpilot-upgrade] ERROR: %s\n' "$*" >&2 2>/dev/null || true; exit 1; }
# relay TEXT: another program's captured output, line by line, through log.
relay() {
  while IFS= read -r line; do [ -z "$line" ] || log "$line"; done <<RELAY
$1
RELAY
}

# The service's environment file. Neither sudo nor the System page's update hands this script the
# service's environment, so what the service was given - where its database is, where it listens -
# is read from here.
ENV_FILE=/etc/boxpilot/boxpilot.env
# env_file_value FILE KEY: the value systemd gives KEY when FILE is an EnvironmentFile= (nothing when
# it gives none), by systemd's own rules (src/basic/env-file.c; server/env-file.mjs is the same in
# JavaScript, and tests/ubuntu/env-file-parity.sh holds both to systemd). CR and LF end a line; # and
# ; start a comment only where a key could start, so `9000   # moved` is all value; blanks around
# the key, "=" and an unquoted value go; a quote runs to its match, over lines if need be, and what
# follows it runs on into the value (`"9000" # web` is `9000# web`); outside quotes a backslash keeps
# the next character and joins lines; the last assignment wins; `export KEY=1` assigns nothing.
env_file_value() {
  awk -v want="$2" '
    function add(s) { val = val s; kept = length(val) }
    function push() {
      sub(/[ \t]+$/, "", key)
      if (key == want) { found = 1; out = substr(val, 1, kept) }
      key = ""; val = ""; kept = 0
    }
    { text = text $0 "\n" }
    END {
      st = "prekey"; n = length(text)
      for (i = 1; i <= n; i++) {
        c = substr(text, i, 1); eol = c == "\n" || c == "\r"; blank = eol || c == " " || c == "\t"
        if (st == "prekey") { if (c == "#" || c == ";") st = "comment"; else if (!blank) { st = "key"; key = c } }
        else if (st == "key") { if (eol) st = "prekey"; else if (c == "=") { st = "pre"; val = ""; kept = 0 } else key = key c }
        else if ((st == "pre" || st == "value") && eol) { push(); st = "prekey" }
        else if (st == "pre") { if (c == "\047") st = "single"; else if (c == "\"") st = "double"; else if (c == "\\") st = "escape"; else if (!blank) { st = "value"; add(c) } }
        else if (st == "value") { if (c == "\\") { st = "escape"; kept = length(val) } else if (blank) val = val c; else add(c) }
        else if (st == "escape") { st = "value"; if (!eol) add(c) }
        else if (st == "single") { if (c == "\047") st = "pre"; else add(c) }
        else if (st == "double") { if (c == "\"") st = "pre"; else if (c == "\\") st = "dqescape"; else add(c) }
        else if (st == "dqescape") { st = "double"; if (index("\"\\`$", c)) add(c); else if (c != "\n") add("\\" c) }
        else if (st == "comment") { if (c == "\\") st = "cescape"; else if (eol) st = "prekey" }
        else if (st == "cescape") st = eol ? "prekey" : "comment"
      }
      if (st != "prekey" && st != "key" && st != "comment" && st != "cescape") push()
      if (found) printf "%s", out
    }' "$1"
}
# env_value KEY: what the service's env file gives KEY; empty when it gives nothing.
env_value() {
  [ -f "$ENV_FILE" ] || return 0
  env_file_value "$ENV_FILE" "$1"
}
# port_of VALUE: the port the web service listens on for a BOXPILOT_PORT value. It takes it with
# parseInt (server/env-file.mjs webPortOf): the leading digits after blanks and a "+", so
# `9000   # moved off 8787` is 9000; 8787 when there are none or they are no port.
port_of() {
  set -- "$(printf '%s' "$1" | tr '\n' ' ' | sed -n 's/^[[:space:]]*+\{0,1\}0*\([0-9][0-9]*\).*/\1/p')"
  case "$1" in
    ''|??????*) echo 8787 ;;
    *) if [ "$1" -ge 1 ] && [ "$1" -le 65535 ]; then echo "$1"; else echo 8787; fi ;;
  esac
}

# The health check asks the web service where it listens: the env file's port, on loopback unless
# it listens on one other address. It always asked 127.0.0.1:8787, so on a box installed with
# --port every update rolled back - after the new version had already started on the database.
# BOXPILOT_HEALTH_URL overrides it.
WEB_PORT="$(port_of "$(env_value BOXPILOT_PORT)")"
WEB_HOST="$(env_value BOXPILOT_HOST)"
case "$WEB_HOST" in
  ''|0.0.0.0|::) WEB_HOST=127.0.0.1 ;;
  *:*) WEB_HOST="[${WEB_HOST}]" ;;
esac
HEALTH_URL="${BOXPILOT_HEALTH_URL:-http://${WEB_HOST}:${WEB_PORT}/api/v1/health}"

# helper_up TRIES: boxpilot-helper is up - active, with its socket - for three checks in a row, a
# second apart, within TRIES checks. The health check cannot tell: it is the web service's alone,
# and the web service only Wants= the helper, so it answers with the helper down. Nor can the
# restart: the helper's unit is Type=simple, so `systemctl restart` exits 0 once it has forked,
# whether or not it gets as far as listening.
HELPER_SOCKET="${BOXPILOT_HELPER_SOCKET:-/run/boxpilot/helper.sock}"
helper_up() {
  steady=0; tries=0
  while [ "$steady" -lt 3 ] && [ "$tries" -lt "$1" ]; do
    tries=$((tries + 1))
    if systemctl is-active --quiet boxpilot-helper.service && [ -S "$HELPER_SOCKET" ]; then steady=$((steady + 1)); else steady=0; fi
    sleep 1
  done
  [ "$steady" -ge 3 ]
}

# The database the running BoxPilot keeps its state in: where the service's environment file says,
# otherwise the default. BOXPILOT_DATABASE and BOXPILOT_DB_COPY_DIR override both for a test or an
# unusual layout; the copy goes beside the database unless told otherwise.
STATE_DIR="${BOXPILOT_STATE_DIRECTORY:-}"
[ -n "$STATE_DIR" ] || STATE_DIR="$(env_value BOXPILOT_STATE_DIRECTORY)"
STATE_DIR="${STATE_DIR:-/var/lib/boxpilot}"
DATABASE="${BOXPILOT_DATABASE:-${STATE_DIR}/boxpilot.sqlite3}"
DB_COPY_DIR="${BOXPILOT_DB_COPY_DIR:-$(dirname "$DATABASE")}"
# The copy this run made, once it has made one; the rollback names it.
DB_COPY=""

# Read-only open, VACUUM INTO (one consistent file, WAL included, while the service keeps running),
# then an integrity check of the copy. Prints the copy's size in bytes, or one line saying why not
# on stderr with a non-zero exit. Runs under the Node the service uses.
DB_COPY_JS='
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";
const [source, target] = process.argv.slice(1);
try {
  const live = new DatabaseSync(source, { readOnly: true });
  try {
    live.exec("PRAGMA busy_timeout = 15000");
    live.prepare("VACUUM INTO ?").run(target);
  } finally { live.close(); }
  const copy = new DatabaseSync(target, { readOnly: true });
  let verdict;
  try { verdict = copy.prepare("PRAGMA integrity_check").all().map((row) => String(Object.values(row)[0])); } finally { copy.close(); }
  if (verdict.length !== 1 || verdict[0] !== "ok") throw new Error(`the copy failed its integrity check (${verdict.slice(0, 3).join("; ")})`);
  process.stdout.write(`${statSync(target).size}\n`);
} catch (error) {
  process.stderr.write(`${String(error?.message ?? error).split("\n")[0]}\n`);
  process.exitCode = 1;
}
'

# verify_release URL TAG EXPECTED-COMMIT SIGNERS DIR: fetch TAG from URL with git, check it is an
# annotated tag a key in SIGNERS signed (git verify-tag, SSH format), that it points at EXPECTED (when
# one is given), and write that commit's tree into DIR. Prints the commit. Nothing is written to DIR
# unless every check passed. Kept as one program so scripts/boxpilot-upgrade.test.mjs runs it as is.
VERIFY_RELEASE_SH='
set -eu
url="$1"; tag="$2"; expect="$3"; signers="$4"; out="$5"
work="$(mktemp -d)"
trap "rm -rf \"$work\"" EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
git -C "$work" init -q
if ! git -C "$work" fetch -q --depth 1 --no-tags "$url" "+refs/tags/$tag:refs/tags/$tag" 2>"$work/fetch.err"; then
  echo "could not fetch $tag from $url: $(tail -n 1 "$work/fetch.err")" >&2; exit 2
fi
if [ "$(git -C "$work" cat-file -t "refs/tags/$tag")" != tag ]; then
  echo "$tag is a lightweight tag, which carries no signature" >&2; exit 3
fi
# verify-tag checks the signature, not the name: an old signed tag object pushed under a new ref name
# would pass and install an old release. The name inside the signed object has to be the one asked for.
named="$(git -C "$work" cat-file tag "refs/tags/$tag" | sed -n "/^\$/q;s/^tag //p")"
if [ "$named" != "$tag" ]; then
  echo "refs/tags/$tag holds the signed tag $named, not $tag" >&2; exit 3
fi
# gpg.format only picks how to sign; to verify, git follows the signature block, so a PGP signature
# would be checked against the GnuPG keyring of root. Only an SSH signature by the release key counts.
if ! git -C "$work" -c gpg.format=ssh -c gpg.ssh.allowedSignersFile="$signers" -c gpg.openpgp.program=/bin/false -c gpg.x509.program=/bin/false verify-tag "$tag" >/dev/null 2>"$work/verify.err"; then
  echo "$tag is not signed by the release key in $signers ($(grep -v "^$" "$work/verify.err" | tail -n 1))" >&2; exit 3
fi
commit="$(git -C "$work" rev-parse "refs/tags/$tag^{commit}")"
if [ -n "$expect" ] && [ "$commit" != "$expect" ]; then
  echo "$tag points at $commit, not $expect" >&2; exit 3
fi
# To a file first: in a pipe, a failed archive could still leave tar exiting 0 with half a tree.
git -C "$work" archive --format=tar -o "$work/release.tar" "$commit"
tar -x -C "$out" -f "$work/release.tar"
echo "$commit"
'

# verify_prebuilt ASSET VERSION COMMIT SIGNERS DIR: check a release's prebuilt tree (ASSET, with
# ASSET.sha256 and, when SIGNERS names the release key's file, ASSET.sig beside it) and unpack it into
# DIR. It must match its checksum, hold only plain files and folders inside itself, and say in its
# release.json that it is BoxPilot VERSION built from COMMIT (when one is given). The signature is an
# SSH one in the boxpilot-release namespace, so a tag's signature (namespace git) is not one. Nothing
# is written to DIR unless every check passed. Kept as one program so a test runs it as is.
VERIFY_PREBUILT_SH='
set -eu
asset="$1"; version="$2"; commit="$3"; signers="$4"; out="$5"
name="${asset##*/}"
work="$(mktemp -d)"
trap "rm -rf \"$work\"" EXIT
[ -s "$asset" ] || { echo "the release has no $name" >&2; exit 2; }
want="$(awk "NR == 1 { print \$1 }" "$asset.sha256" 2>/dev/null || true)"
if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum < "$asset" | awk "{ print \$1 }")"; else got="$(shasum -a 256 < "$asset" | awk "{ print \$1 }")"; fi
if [ "${#want}" -ne 64 ] || [ "$got" != "$want" ]; then echo "$name does not match its checksum" >&2; exit 3; fi
if [ -n "$signers" ]; then
  [ -s "$asset.sig" ] || { echo "$name carries no signature, and this server installs only releases its release key signed" >&2; exit 3; }
  sed -E -n "s/^boxpilot-release (namespaces=\"[^\"]*\" )?/boxpilot-release namespaces=\"boxpilot-release\" /p" "$signers" > "$work/signers"
  if ! ssh-keygen -Y verify -f "$work/signers" -I boxpilot-release -n boxpilot-release -s "$asset.sig" < "$asset" >/dev/null 2>"$work/verify.err"; then
    echo "$name is not signed by the release key in $signers ($(grep -v "^\$" "$work/verify.err" | tail -n 1))" >&2; exit 3
  fi
fi
tar -tvzf "$asset" > "$work/list" 2>/dev/null || { echo "$name is not a readable archive" >&2; exit 3; }
tar -tzf "$asset" > "$work/names"
if grep -q -v "^[-d]" "$work/list" || grep -q " link to " "$work/list"; then echo "$name holds something other than files and folders" >&2; exit 3; fi
if grep -q -E "^/|(^|/)\.\.(/|\$)" "$work/names"; then echo "$name holds a path outside its own folder" >&2; exit 3; fi
release="$(tar -xzf "$asset" -O ./release.json 2>/dev/null || true)"
case "$release" in
  "{\"version\":\"$version\",\"commit\":\"$commit\"}") ;;
  "{\"version\":\"$version\",\"commit\":\""*"\"}") [ -z "$commit" ] || { echo "$name was built from another commit than $commit" >&2; exit 3; } ;;
  *) echo "$name is not BoxPilot $version" >&2; exit 3 ;;
esac
tar -xzf "$asset" -C "$out" --no-same-owner
echo "$version"
'

[ "$(id -u)" -eq 0 ] || fail "run with sudo (root is required to replace ${INSTALL_DIR} and restart units)"
for tool in curl tar flock; do command -v "$tool" >/dev/null 2>&1 || fail "$tool is required"; done

# One upgrade at a time, for the whole run. Two started two seconds apart on the owner's server: two
# previous trees (one of them the new version itself), two database copies, the service started
# twice, and a healthy end only by luck. The lock lives in /run, so a reboot never leaves one behind,
# and it is released when this shell exits, however it exits. Who holds it is written into the lock
# file, so a second run can say who to wait for. The System page's update checks the same lock
# before it starts one (server/tasks/update.mjs).
UPGRADE_LOCK="${BOXPILOT_UPGRADE_LOCK:-/run/boxpilot-upgrade.lock}"
exec 9>>"$UPGRADE_LOCK"
if ! flock -n 9; then
  holder="$(tr '\n' ' ' < "$UPGRADE_LOCK" 2>/dev/null | sed 's/ *$//')"
  fail "another BoxPilot update is already running (${holder:-it holds ${UPGRADE_LOCK}}). Nothing was changed; wait for it to finish, then run this again if it is still needed."
fi
: > "$UPGRADE_LOCK"
printf 'pid=%s ref=%s started=%s by=%s\n' "$$" "$REF" "$STAMP" "${BOXPILOT_UPDATE_UNIT:-hand}" > "$UPGRADE_LOCK"

# Staging trees earlier runs left: one stopped outright part way through its build (SIGKILL, a
# power cut) kept a whole copy of BoxPilot in /opt that nothing came back for. With the lock held,
# no other upgrade is building in one.
for leftover in "${INSTALL_DIR}".staging.*; do
  [ -d "$leftover" ] || continue
  rm -rf "$leftover"
  log "removed ${leftover}, which an earlier update left unfinished"
done

# Resolve the Node.js runtime. Prefer an explicit override, then the unit drop-in, then PATH, then the documented path.
NODE_BIN="${BOXPILOT_NODE_BIN:-}"
if [ -z "$NODE_BIN" ]; then
  for conf in /etc/systemd/system/boxpilot.service.d/*.conf; do
    [ -f "$conf" ] || continue
    candidate="$(sed -n 's|^ExecStart=\([^ ]*node\) .*|\1|p' "$conf" | tail -n 1)"
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then NODE_BIN="$candidate"; break; fi
  done
fi
if [ -z "$NODE_BIN" ]; then
  if command -v node >/dev/null 2>&1; then NODE_BIN="$(command -v node)"; elif [ -x /usr/local/bin/node ]; then NODE_BIN=/usr/local/bin/node; fi
fi
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || fail "could not find a Node.js runtime; set BOXPILOT_NODE_BIN=/path/to/node"
NODE_DIR="$(dirname "$NODE_BIN")"
PATH="${NODE_DIR}:${PATH}"; export PATH
NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 24 ] || fail "Node.js 24 or newer is required (found $("$NODE_BIN" --version) at ${NODE_BIN})"
command -v npm >/dev/null 2>&1 || fail "npm was not found next to ${NODE_BIN}"
log "using $("$NODE_BIN" --version) at ${NODE_BIN}"

cleanup_staging() { [ ! -d "$STAGING" ] || rm -rf "$STAGING"; [ ! -d "${STAGING}.prebuilt" ] || rm -rf "${STAGING}.prebuilt"; }

# Stopped before anything changed (an SSH session dropping during `curl | sudo sh`, Ctrl-C, systemd
# stopping the update unit): only the staging tree exists, and it goes. It used to stay in /opt for
# good. The traps armed before the service is stopped (step 4) take over from this one.
stopped_building() {
  trap '' HUP INT TERM PIPE
  cleanup_staging
  fail "stopped before ${INSTALL_DIR} was touched; removed ${STAGING}"
}
trap stopped_building HUP INT TERM PIPE

# 1. Download
SIGNERS="${BOXPILOT_RELEASE_SIGNERS:-/var/lib/boxpilot-managed/release-signers}"
mkdir -p "$STAGING"
# The release a ref names. The System page passes the commit it reviewed and the tag beside it; by
# hand, name the tag.
case "$REF" in
  v[0-9]*) TAG="$REF"; EXPECT="" ;;
  *) TAG="${BOXPILOT_UPDATE_TAG:-}"; EXPECT="$REF" ;;
esac
if [ -s "$SIGNERS" ]; then
  [ -n "$TAG" ] || { cleanup_staging; fail "this server only builds signed releases (${SIGNERS}); name a release tag such as v1.2.3, not ${REF}. Nothing was changed."; }
  # Root's own file: one the web service's user could write would let it pick the key.
  case "$(stat -c "%u %a" "$SIGNERS" 2>/dev/null)" in
    "0 "[0-7][0145][0145]|"0 "[0-7][0-7][0145][0145]) ;;
    *) cleanup_staging; fail "${SIGNERS} must be owned by root and writable by nobody else. Nothing was changed." ;;
  esac
  for tool in git ssh-keygen; do command -v "$tool" >/dev/null 2>&1 || { cleanup_staging; fail "$tool is required to check the release signature. Nothing was changed."; }; done
fi

# The release's prebuilt tree (M62): what CI built and tested, so a server neither type-checks nor
# installs the dev dependencies to update. Anything wrong with it is said and the ref is built from
# source instead, which on a server with a release key is the signed tag's own check below.
PREBUILT=0
if [ -n "$TAG" ] && [ "${BOXPILOT_PREBUILT:-1}" != 0 ]; then
  ASSET="boxpilot-${TAG#v}.tar.gz"
  FETCHED="${STAGING}.prebuilt"
  mkdir -p "$FETCHED"
  if [ -n "${BOXPILOT_PREBUILT_FROM:-}" ]; then
    for file in "$ASSET" "${ASSET}.sha256" "${ASSET}.sig"; do [ ! -f "${BOXPILOT_PREBUILT_FROM}/${file}" ] || cp "${BOXPILOT_PREBUILT_FROM}/${file}" "${FETCHED}/${file}"; done
  else
    RELEASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
    log "downloading the prebuilt ${ASSET} from ${RELEASE_URL}"
    if curl -fsSL --max-time 900 -o "${FETCHED}/${ASSET}" "${RELEASE_URL}/${ASSET}" 2>/dev/null; then
      curl -fsSL --max-time 60 -o "${FETCHED}/${ASSET}.sha256" "${RELEASE_URL}/${ASSET}.sha256" 2>/dev/null || true
      [ ! -s "$SIGNERS" ] || curl -fsSL --max-time 60 -o "${FETCHED}/${ASSET}.sig" "${RELEASE_URL}/${ASSET}.sig" 2>/dev/null || true
    fi
  fi
  KEYFILE=""; [ ! -s "$SIGNERS" ] || KEYFILE="$SIGNERS"
  if sh -c "$VERIFY_PREBUILT_SH" verify-prebuilt "${FETCHED}/${ASSET}" "${TAG#v}" "$EXPECT" "$KEYFILE" "$STAGING" >/dev/null 2>"${STAGING}.verify"; then
    PREBUILT=1
    if [ -n "$KEYFILE" ]; then CHECKED="its checksum and the release key"; else CHECKED="its checksum"; fi
    log "the prebuilt tree of ${TAG} matches ${CHECKED}; no build needed"
  else
    log "not using a prebuilt tree ($(tail -n 1 "${STAGING}.verify" 2>/dev/null)); building ${TAG} from source"
    rm -rf "$STAGING"; mkdir -p "$STAGING"
  fi
  rm -rf "$FETCHED" "${STAGING}.verify"
fi

if [ "$PREBUILT" -eq 1 ]; then
  :
elif [ -s "$SIGNERS" ]; then
  log "checking that ${TAG} is signed by the release key in ${SIGNERS}"
  if ! VERIFIED="$(sh -c "$VERIFY_RELEASE_SH" verify-release "https://github.com/${REPO}.git" "$TAG" "$EXPECT" "$SIGNERS" "$STAGING" 2>"${STAGING}.verify")"; then
    reason="$(tail -n 1 "${STAGING}.verify" 2>/dev/null)"; rm -f "${STAGING}.verify"
    cleanup_staging; fail "${reason:-the release could not be verified}. Nothing was changed."
  fi
  rm -f "${STAGING}.verify"
  # The signed tree must be the release the tag names: an older release signed long ago is not an update.
  SIGNED_VERSION="$("$NODE_BIN" -p 'require(process.argv[1]).version' "${STAGING}/package.json" 2>/dev/null || true)"
  [ "v${SIGNED_VERSION}" = "$TAG" ] || { cleanup_staging; fail "${TAG} holds BoxPilot ${SIGNED_VERSION:-of no version}, not ${TAG#v}. Nothing was changed."; }
  log "${TAG} is signed by the release key; building commit ${VERIFIED}"
else
  log "downloading ${REPO}@${REF}"
  if ! curl -fsSL "https://codeload.github.com/${REPO}/tar.gz/${REF}" | tar -xz -C "$STAGING" --strip-components=1; then
    cleanup_staging; fail "download or extraction failed for ${REPO}@${REF} (does the ref exist?)"
  fi
fi
[ -f "${STAGING}/package.json" ] || { cleanup_staging; fail "downloaded tree has no package.json"; }
NEW_VERSION="$("$NODE_BIN" -p 'require(process.argv[1]).version' "${STAGING}/package.json")"

# 2. Build
if [ "$PREBUILT" -eq 0 ]; then
  log "building BoxPilot ${NEW_VERSION} in ${STAGING}"
  set +e
  (
    cd "$STAGING" &&
    npm ci --no-audit --no-fund --loglevel=error &&
    npm run build --silent &&
    npm prune --omit=dev --no-audit --no-fund --loglevel=error
  )
  BUILD_STATUS=$?
  set -e
  [ "$BUILD_STATUS" -eq 0 ] || { cleanup_staging; fail "build failed; ${INSTALL_DIR} was not touched"; }
fi
[ -f "${STAGING}/server/index.mjs" ] && [ -f "${STAGING}/dist/index.html" ] || { cleanup_staging; fail "build output incomplete"; }
chown -R root:root "$STAGING"
chmod 0755 "$STAGING"

OLD_VERSION=""
if [ -d "$INSTALL_DIR" ]; then
  OLD_VERSION="$("$NODE_BIN" -p 'try { require(process.argv[1]).version } catch { "unknown" }' "${INSTALL_DIR}/package.json" 2>/dev/null || echo unknown)"
fi

# 3. A copy of the database, before anything changes.
#
# A release can migrate or rewrite the database (new settings, the stored-secret scrub), and the
# rollback below only puts the old code back. The old code with a database the new one changed is
# not the old BoxPilot, so the copy is taken here, from the version still running, as late as
# possible (after the build) so it misses as little as it can. No copy, no upgrade: a server
# without room for one is also a server where the upgrade is the riskiest.
if [ -n "$OLD_VERSION" ]; then
  if [ ! -f "$DATABASE" ]; then
    log "no database at ${DATABASE}; nothing to copy"
  else
    DB_COPY="${DB_COPY_DIR}/boxpilot-rollback-${OLD_VERSION}-${STAMP}.sqlite3"
    log "copying the database ${OLD_VERSION} wrote to ${DB_COPY}"
    # umask 077 in the subshell: VACUUM INTO creates the file 0644, and a copy of the database holds
    # everything the database does. It gets the live file's owner and mode below.
    # Opened as the database's own user, the way the service opens it: root opening it while the
    # service is stopped could create its -wal/-shm files owned by root, and the service could then
    # not open its own database. From /, so root's home not being readable to that user is no matter.
    DB_OWNER="$(stat -c %U "$DATABASE")"
    AS_OWNER=""
    # Root finishes the copy only in a folder root owns: in anyone else's, the name could be a link.
    if [ "$DB_OWNER" = root ] && [ "$(stat -c %U "$DB_COPY_DIR")" != root ]; then
      cleanup_staging
      fail "the database is root's but ${DB_COPY_DIR} belongs to $(stat -c %U "$DB_COPY_DIR"), so its copy cannot be made safely. Nothing was changed. Give the database to the service's user, or set BOXPILOT_DB_COPY_DIR to a folder root owns."
    fi
    if [ "$DB_OWNER" != root ]; then
      command -v runuser >/dev/null 2>&1 || fail "runuser is required to copy the database as ${DB_OWNER}"
      AS_OWNER="runuser -u ${DB_OWNER} --"
    fi
    COPY_OK=0; reason=""
    # shellcheck disable=SC2086 # AS_OWNER is a command prefix, empty or three words.
    if ! copied="$(cd / && umask 077 && $AS_OWNER "$NODE_BIN" --no-warnings --input-type=module -e "$DB_COPY_JS" "$DATABASE" "$DB_COPY" 2>&1)"; then
      reason="$(printf '%s\n' "$copied" | tail -n 1)"
    # The copy sits in the database's own folder, which its user can write while the service still
    # runs: root following a name there could be led by a link to any file on the server. Copied as
    # that user, the copy is theirs already, and its mode is set as that user too, who can change no
    # file but their own. Only a database root owns, in a folder root owns, is finished by root.
    # shellcheck disable=SC2086 # AS_OWNER is a command prefix, empty or three words.
    elif [ -n "$AS_OWNER" ] && ! $AS_OWNER chmod --reference="$DATABASE" "$DB_COPY"; then
      reason="the copy could not be given the database's mode"
    # The database's group as well, when its user is in that group (a 0640 database read by a group).
    # shellcheck disable=SC2086 # AS_OWNER is a command prefix, empty or three words.
    elif [ -n "$AS_OWNER" ] && id -nG "$DB_OWNER" | tr ' ' '\n' | grep -qxF "$(stat -c %G "$DATABASE")" && ! $AS_OWNER chgrp --reference="$DATABASE" "$DB_COPY"; then
      reason="the copy could not be given the database's group"
    elif [ -z "$AS_OWNER" ] && { ! chown --no-dereference --reference="$DATABASE" "$DB_COPY" || ! chmod --reference="$DATABASE" "$DB_COPY"; }; then
      reason="the copy could not be given the database's owner and mode"
    else
      COPY_OK=1
    fi
    if [ "$COPY_OK" -ne 1 ]; then
      rm -f "$DB_COPY" "${DB_COPY}-journal" "${DB_COPY}-wal" "${DB_COPY}-shm"
      DB_COPY=""
      cleanup_staging
      fail "could not copy the database to ${DB_COPY_DIR}: ${reason:-no reason given}. Nothing was changed: BoxPilot ${OLD_VERSION} is still running from ${INSTALL_DIR}. Make room in ${DB_COPY_DIR} (or fix what the reason names) and run the update again."
    fi
    log "database copy: ${DB_COPY} ($(printf '%s\n' "$copied" | tail -n 1) bytes, integrity ok)"
  fi
fi

# 4. Swap
#
# Units this run replaced, so a rollback can put the old ones back with the old tree.
REPLACED_UNITS=""
# The fstab copy a backup-destination move saved, so a rollback can put the old mount point back.
BACKUP_MOUNT_UNDO=""
# Whether the model gateway (M45.3) is running now, asked before anything is stopped: its unit is
# part of the helper's and the web service's, so stopping either stops it, and only what was
# running is started again. It runs only once the owner has connected Claude.
GATEWAY_WAS_RUNNING=0
if systemctl is-active --quiet boxpilot-model-gateway.service 2>/dev/null; then GATEWAY_WAS_RUNNING=1; fi

# Put the old BoxPilot back. Safe to fire at any point from the moment the service is stopped: if
# the swap has not happened yet, the current tree IS the old one and is left where it is; if the
# old tree has been moved aside, it is moved back; if the new tree is in place, it is kept as
# evidence and the old one restored.
rollback() {
  trap - EXIT
  # Every step is tried: one that fails (a line that cannot be written, a unit that will not stop)
  # must not end the rollback before the old tree is back and restarted.
  set +e
  # A second signal (the session dropping while the first is handled, systemd stopping the update
  # unit) must not cut the way back short and leave the box with neither tree running. Nor may a
  # write to a terminal or pipe that has gone: ignored, it fails and log() goes on.
  trap '' HUP INT TERM PIPE
  log "rolling back to the previous version's files"
  systemctl stop boxpilot.service 2>/dev/null || true
  # The old helper looks for the backup destination where it used to be. Undone while the new tree,
  # which made the move, is still at INSTALL_DIR; the move only ever happens after the swap. Its
  # output is captured and relayed, so nobody reading cannot stop it halfway either.
  if [ -n "$BACKUP_MOUNT_UNDO" ]; then
    systemctl stop boxpilot-helper.service 2>/dev/null || true
    if undone="$("$NODE_BIN" "${INSTALL_DIR}/scripts/boxpilot-backup-mount-move.mjs" undo "$BACKUP_MOUNT_UNDO" 2>&1)"; then
      relay "$undone"
      log "moved the backup destination back to /mnt/boxpilot-backup"
    else
      relay "$undone"
      log "could not move the backup destination back; fstab from before the upgrade is ${BACKUP_MOUNT_UNDO}"
    fi
  fi
  # Whether the old tree is at INSTALL_DIR: it never left (the swap had not happened), or it went
  # back. Each move is checked: the rollback used to say "previous tree restored" either way.
  RESTORED=1
  if [ -d "$PREVIOUS" ]; then
    if [ -d "$INSTALL_DIR" ]; then
      rm -rf "${INSTALL_DIR}.failed.${STAMP}"
      mv "$INSTALL_DIR" "${INSTALL_DIR}.failed.${STAMP}"
    fi
    # Never into the new tree: a move aside that failed leaves it where it is, and says so.
    if [ -e "$INSTALL_DIR" ]; then
      RESTORED=0
      log "could not move the new version's files aside; the previous version's files are still at ${PREVIOUS}"
    elif ! mv "$PREVIOUS" "$INSTALL_DIR"; then
      RESTORED=0
      log "could not move the previous version's files back to ${INSTALL_DIR}; they are still at ${PREVIOUS}"
    fi
  fi
  # Old code under new unit files would keep failing for the same reason the upgrade did.
  for name in $REPLACED_UNITS; do
    [ -f "/etc/systemd/system/${name}.pre-${STAMP}" ] || continue
    mv "/etc/systemd/system/${name}.pre-${STAMP}" "/etc/systemd/system/${name}"
    log "restored unit ${name}"
  done
  systemctl daemon-reload 2>/dev/null || true
  systemctl restart boxpilot-helper.service 2>/dev/null || log "boxpilot-helper.service did not restart"
  systemctl restart boxpilot.service 2>/dev/null || log "boxpilot.service did not restart"
  # The agents runner (M37) only when the owner turned it on: try-restart leaves a stopped unit stopped.
  systemctl try-restart boxpilot-agents.service 2>/dev/null || true
  # The model gateway as it was: on the old code and under the old unit again, if it was running.
  if [ "$GATEWAY_WAS_RUNNING" -eq 1 ]; then
    systemctl restart boxpilot-model-gateway.service 2>/dev/null || log "boxpilot-model-gateway.service did not restart"
  fi
  # The code is back; the database is whatever the new version left. Usually that is fine - most
  # releases change nothing in it - but if the old version cannot read it, this is the way back.
  if [ -n "$DB_COPY" ]; then
    log "the database as ${OLD_VERSION} left it is ${DB_COPY}"
    log "if ${OLD_VERSION} misbehaves on the current database: System, Housekeeping, Database copies from updates, Put back on that copy; or by hand: systemctl stop boxpilot, copy that file over ${DATABASE} (keeping its owner and mode), delete ${DATABASE}-wal and ${DATABASE}-shm, and start boxpilot. Anything recorded after ${STAMP} is not in the copy."
  fi
  if [ "$RESTORED" -ne 1 ]; then
    if [ -e "$INSTALL_DIR" ]; then
      trees="the new version's files are still at ${INSTALL_DIR}"
    else
      trees="${INSTALL_DIR} is missing"
      [ ! -d "${INSTALL_DIR}.failed.${STAMP}" ] || trees="${trees}, the new version's files are at ${INSTALL_DIR}.failed.${STAMP}"
    fi
    fail "update failed and the previous version's files could not be put back: they are at ${PREVIOUS}; ${trees}. Move ${PREVIOUS} to ${INSTALL_DIR} by hand, then restart boxpilot-helper and boxpilot."
  fi
  # Whether the old version is really back: a restart's exit code says little, so the service is
  # asked, as the upgrade asks the new one, for a short while, and then the helper is checked as the
  # upgrade checks it: the web service answers with the helper down. Bounded, so a TERM's rollback
  # still ends well inside systemd's stop timeout.
  case "$OLD_VERSION" in ''|unknown) wanted='"status":"ok"' ;; *) wanted="\"version\":\"${OLD_VERSION}\"" ;; esac
  if ! systemctl is-enabled boxpilot.service >/dev/null 2>&1; then
    back="boxpilot.service is not enabled, so nothing was asked"
  else
    back=""; attempt=0
    while [ -z "$back" ] && [ "$attempt" -lt 10 ]; do
      attempt=$((attempt + 1))
      case "$(curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null)" in *"$wanted"*) back="and BoxPilot ${OLD_VERSION} answers at ${HEALTH_URL}" ;; *) sleep 1 ;; esac
    done
  fi
  helper_down=""
  helper_up 10 || helper_down="boxpilot-helper is not up with its socket at ${HELPER_SOCKET}"
  if [ -z "$back" ]; then
    back="but BoxPilot ${OLD_VERSION} did not answer at ${HEALTH_URL} after the restart"
    [ -z "$helper_down" ] || back="${back}, and ${helper_down}"
    back="${back}; journalctl -u boxpilot -u boxpilot-helper says why"
  elif [ -n "$helper_down" ]; then
    case "$back" in
      and*) back="${back}, but ${helper_down}; journalctl -u boxpilot-helper says why" ;;
      *) back="${back}, and ${helper_down}" ;;
    esac
  fi
  if [ -d "${INSTALL_DIR}.failed.${STAMP}" ]; then
    fail "update failed; previous version's files restored, ${back} (failed version's files kept at ${INSTALL_DIR}.failed.${STAMP})"
  fi
  fail "update failed before the new version's files were in place; the previous BoxPilot was left as it was, ${back}"
}

HAD_PREVIOUS=0
if [ -d "$INSTALL_DIR" ]; then
  log "stopping services and replacing ${INSTALL_DIR} (${OLD_VERSION} -> ${NEW_VERSION})"
  HAD_PREVIOUS=1
  # Armed BEFORE the service is stopped and the tree moved, not after. It used to be armed only
  # once the new tree was in place, which left a window - the old tree moved aside, the new one not
  # yet moved in - where a failure exited with no /opt/boxpilot at all and the service stopped,
  # and nothing to put it back. From here until the health check passes, any failure must restore
  # the old BoxPilot rather than leave the box without one.
  trap 'rollback' EXIT
  # A signal too: an SSH session dropping during `curl | sudo sh` (HUP), Ctrl-C, or systemd stopping
  # the update unit or shutting down (TERM). dash, Ubuntu's sh, runs no EXIT trap for a signal that
  # kills it, so without these the upgrade died with both services stopped on the new, unchecked tree.
  # PIPE as well: a line written to a pipe nobody reads any more (a `| tee` stopped, the terminal
  # behind it gone) killed the script there the same way. A PIPE that was ignored when the script
  # started (a systemd unit, the System page's update) stays ignored: the write fails, log() goes on.
  trap 'exit 1' HUP INT TERM PIPE
  systemctl stop boxpilot.service 2>/dev/null || true
  mv "$INSTALL_DIR" "$PREVIOUS"
else
  log "no existing ${INSTALL_DIR}; installing fresh"
fi
mv "$STAGING" "$INSTALL_DIR"
# A fresh install has nothing to roll back to: the staging tree is the install now.
[ "$HAD_PREVIOUS" -eq 1 ] || trap - HUP INT TERM PIPE

# 5. Units (only when changed; keep a copy of the old one)
UNITS_CHANGED=0
for unit in "${INSTALL_DIR}"/deploy/*.service "${INSTALL_DIR}"/deploy/*.timer; do
  [ -f "$unit" ] || continue
  name="$(basename "$unit")"
  target="/etc/systemd/system/${name}"
  if [ -f "$target" ] && cmp -s "$unit" "$target"; then continue; fi
  if [ -f "$target" ]; then cp -p "$target" "${target}.pre-${STAMP}"; REPLACED_UNITS="${REPLACED_UNITS} ${name}"; fi
  install -m 0644 "$unit" "$target"
  UNITS_CHANGED=$((UNITS_CHANGED + 1))
  log "installed unit ${name}"
done
systemctl daemon-reload

# 6. The backup destination's new place. The helper's sandbox is given /mnt/boxpilot, never an
# automount point, so a NAS that is off can no longer stop the helper from starting; a destination
# still at /mnt/boxpilot-backup is moved under it. Nothing to move is the common case. A move that
# cannot happen (the share is in use) leaves fstab as it was and the upgrade goes on: the helper
# starts either way, and Repair offers the same move (storage.backup.relocate) for later.
install -d -o root -g root -m 0755 /mnt/boxpilot
if [ -f "${INSTALL_DIR}/scripts/boxpilot-backup-mount-move.mjs" ]; then
  # Restarted just below anyway; stopped first so its own view of the old mount does not hold it.
  systemctl stop boxpilot-helper.service 2>/dev/null || true
  if moved="$("$NODE_BIN" "${INSTALL_DIR}/scripts/boxpilot-backup-mount-move.mjs" 2>&1)"; then
    # What to undo is kept before anything is written: a rollback from here on must find it.
    BACKUP_MOUNT_UNDO="$(printf '%s\n' "$moved" | sed -n 's/^fstab-copy=//p' | tail -n 1)"
    relay "$moved"
  else
    relay "$moved"
    log "the backup destination stays at /mnt/boxpilot-backup for now; Repair offers to move it"
  fi
fi

# 7. Restart and verify
WEB_RESTARTED=0
systemctl restart boxpilot-helper.service || { [ "$HAD_PREVIOUS" -eq 1 ] && rollback || fail "helper failed to start"; }
if systemctl is-enabled boxpilot.service >/dev/null 2>&1; then
  systemctl restart boxpilot.service || { [ "$HAD_PREVIOUS" -eq 1 ] && rollback || fail "boxpilot failed to start"; }
  WEB_RESTARTED=1
else
  log "boxpilot.service is not enabled yet; skipping web restart and health check (the installer enables it next)"
fi

attempt=0; HEALTHY=0
[ "$WEB_RESTARTED" -eq 1 ] || HEALTHY=1
while [ "$HEALTHY" -ne 1 ] && [ "$attempt" -lt 20 ]; do
  attempt=$((attempt + 1))
  body="$(curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null || true)"
  case "$body" in *"\"version\":\"${NEW_VERSION}\""*) HEALTHY=1; break ;; esac
  sleep 1
done
if [ "$HEALTHY" -ne 1 ]; then
  log "health check at ${HEALTH_URL} did not report version ${NEW_VERSION}; last response: ${body:-<none>}"
  journalctl -u boxpilot.service -u boxpilot-helper.service -n 20 --no-pager 2>/dev/null || true
  if [ "$HAD_PREVIOUS" -eq 1 ]; then rollback; else fail "service unhealthy"; fi
fi

# The helper as well (helper_up). A helper that fails at start (an import error, a sandbox path its
# unit names that is not there) left every host operation failing and nothing rolled back. It has
# a minute and a half to get there.
if ! helper_up 90; then
  log "boxpilot-helper did not stay up with its socket at ${HELPER_SOCKET}"
  journalctl -u boxpilot-helper.service -n 20 --no-pager 2>/dev/null || true
  if [ "$HAD_PREVIOUS" -eq 1 ]; then rollback; else fail "helper unhealthy"; fi
fi
trap - EXIT
trap - HUP INT TERM PIPE

# The agents runner (M37) runs the new code too, but only if the owner turned it on: its unit is
# installed above with the rest and stays disabled until then, and try-restart leaves it so. Its
# failing to start is not the upgrade's failure: it waits for BoxPilot and says why in its journal.
systemctl try-restart boxpilot-agents.service 2>/dev/null || log "boxpilot-agents did not restart; journalctl -u boxpilot-agents says why"

# The model gateway (M45.3) too, when it was running: it holds the Claude key, and left alone it
# went on running the code and the sandbox of whichever release it was started under. A restart
# rather than try-restart, because stopping the helper above stopped it. Not the upgrade's failure
# either: the agents say the cloud model is unreachable, and its journal says why.
if [ "$GATEWAY_WAS_RUNNING" -eq 1 ]; then
  systemctl restart boxpilot-model-gateway.service 2>/dev/null || log "boxpilot-model-gateway did not restart; journalctl -u boxpilot-model-gateway says why"
fi

# The old unit files are only stale once the new version is answering.
for name in $REPLACED_UNITS; do rm -f "/etc/systemd/system/${name}.pre-${STAMP}"; done

# 8. Prune old previous trees.
#
# Both kinds, because only pruning .prev.* is how this server accumulated sixty-nine leftover
# trees: every upgrade that failed its health check left a .failed.<stamp> copy behind and nothing
# ever came back for it. The most recent failure is kept as the evidence for why it did not start.
#
# The newest $KEEP_PREVIOUS by name, and never the copy this run just made (M73): STAMP comes from
# the wall clock, so with the clock behind the copies already here (a dead clock battery before the
# time is set) it sorted oldest and was removed, and the line below pointed at a tree that was gone.
ls -d "${INSTALL_DIR}".prev.* 2>/dev/null | sort -r | awk -v keep="$KEEP_PREVIOUS" -v just="$PREVIOUS" 'NR > keep && $0 != just' | while read -r old; do rm -rf "$old"; log "removed ${old}"; done
ls -d "${INSTALL_DIR}".failed.* 2>/dev/null | sort | head -n -1 | while read -r old; do rm -rf "$old"; log "removed ${old}"; done

# Kept, never pruned here: which old copies to let go of is the owner's call (System, Housekeeping).
if [ -n "$DB_COPY" ]; then log "the database as ${OLD_VERSION} left it stays at ${DB_COPY}"; fi
log "BoxPilot ${NEW_VERSION} (${REF}) is live; ${UNITS_CHANGED} unit file(s) updated; previous version's files at ${PREVIOUS}"
