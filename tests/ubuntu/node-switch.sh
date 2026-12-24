#!/bin/bash
# BoxPilot moving to a newer Node.js, on a real host: the release downloaded from nodejs.org and
# checked, and the switch made by systemd-run and flock as the helper starts it, with the way back.
#
#   sudo bash tests/ubuntu/node-switch.sh /path/to/node-24
#
# DISPOSABLE MACHINES ONLY (CI runs it on GitHub's Ubuntu VMs): it installs Node.js into /opt, links
# it from /usr/local/bin, and creates boxpilot.service and boxpilot-helper.service. The two services
# are stand-ins that start /usr/local/bin/node as the real units do and answer the health check; the
# tasks and the switch script are the shipped ones.
#
#   1. A newer release is staged: beside the old one, with its global packages, nothing moved.
#   2. The switch: the links lead to it and both services really run on it.
#   3. A release BoxPilot does not start on: every link and both services are back on the one before.
#   4. A BoxPilot update holding the lock: the switch stands aside and says why.
#   5. A root task still running (boxpilot-run@): the switch waits for it before it touches anything.
set -uo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root, on a disposable machine" >&2; exit 2; }
NODE="${1:-$(command -v node || true)}"
[ -x "$NODE" ] && [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -ge 24 ] || { echo "pass a Node.js 24 binary as the first argument" >&2; exit 2; }
# The links this test makes are BoxPilot's own: the Node it was given must not be one of them.
NODE="$(readlink -f "$NODE")"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OLD=24.19.0
NEW=24.22.1
NEXT=24.24.0
WORK="$(mktemp -d /var/tmp/bp-node.XXXXXX)"
RECORD=/var/lib/boxpilot-managed/node-switch.json
FAILURES=0
RESULTS=""

section() { printf '\n==== %s ====\n' "$*"; }
note() { printf '    %s\n' "$*"; }
record() { # record PASS|FAIL <what>
  RESULTS="${RESULTS}$1  $2"$'\n'
  printf '  %s  %s\n' "$1" "$2"
  [ "$1" = PASS ] || FAILURES=$((FAILURES + 1))
}
check() { # check <what> <command...>
  local what="$1"; shift
  if "$@"; then record PASS "$what"; else record FAIL "$what"; fi
}
state() { "$NODE" -p "JSON.parse(require('fs').readFileSync('$RECORD','utf8')).$1"; }
runs_on() { # runs_on <unit> <version>
  local pid; pid="$(systemctl show -p MainPID --value "$1")"
  [ "${pid:-0}" -gt 0 ] && [ "$(readlink "/proc/$pid/exe")" = "/opt/node-v$2/bin/node" ]
}
leads_to() { [ "$(readlink -f "/usr/local/bin/$1")" = "$(readlink -f "/opt/node-v$2/bin/$1")" ]; }
answers() { curl -fsS --max-time 3 http://127.0.0.1:8787/api/v1/health >/dev/null; }
# A root task, as boxpilot-run@ runs it.
task() { # task <export> <json>
  "$NODE" --no-warnings --input-type=module -e '
    const [root, name, parameters] = process.argv.slice(1);
    const tasks = await import(`${root}/server/tasks/runtimes.mjs`);
    try { console.log(JSON.stringify(await tasks[name](JSON.parse(parameters), { log: (line) => console.log(`    ${line}`), appRoot: root }))); }
    catch (error) { console.log(`refused: ${error.message}`); process.exitCode = 1; }' "$ROOT" "$1" "$2"
}
# The switch, as server/self-restart.mjs starts it: a transient unit, on the Node being left.
make_switch() { systemd-run --quiet --collect --wait --unit="boxpilot-restart-$RANDOM" "/opt/node-v$1/bin/node" "$ROOT/scripts/boxpilot-node-switch.mjs"; }

cleanup() {
  systemctl stop boxpilot.service boxpilot-helper.service boxpilot-run@bp-test.service 2>/dev/null
  rm -f /etc/systemd/system/boxpilot.service /etc/systemd/system/boxpilot-helper.service /etc/systemd/system/boxpilot-run@.service
  systemctl daemon-reload
  rm -rf "$WORK" "$RECORD" "/opt/node-v$OLD" "/opt/node-v$NEW" "/opt/node-v$NEXT"
  for command in node npm npx bp-tool; do
    [ -L "/usr/local/bin/$command" ] && ! [ -e "/usr/local/bin/$command" ] && rm -f "/usr/local/bin/$command"
  done
}
trap cleanup EXIT

section "A server as boxpilot-install.sh leaves it, on Node.js $OLD"
case "$(uname -m)" in x86_64) ARCH=x64 ;; aarch64) ARCH=arm64 ;; *) echo "no Node.js build for $(uname -m)" >&2; exit 2 ;; esac
curl -fsSL "https://nodejs.org/dist/v$OLD/node-v$OLD-linux-$ARCH.tar.xz" -o "$WORK/old.tar.xz" || { echo "could not download Node.js $OLD" >&2; exit 2; }
mkdir -p "/opt/node-v$OLD" && tar -xJf "$WORK/old.tar.xz" -C "/opt/node-v$OLD" --strip-components=1 --no-same-owner
for command in node npm npx; do ln -sfn "/opt/node-v$OLD/bin/$command" "/usr/local/bin/$command"; done
# A global package with a command, as `npm install -g` leaves one.
mkdir -p "$WORK/bp-tool"
printf '{"name":"bp-tool","version":"1.0.0","bin":{"bp-tool":"cli.js"}}' > "$WORK/bp-tool/package.json"
printf '#!/usr/bin/env node\nconsole.log("tool on", process.version)\n' > "$WORK/bp-tool/cli.js"
( cd "$WORK" && npm pack --silent ./bp-tool >/dev/null && npm install -g --offline --silent --no-audit --no-fund "$WORK/bp-tool-1.0.0.tgz" ) || { echo "could not install the test package" >&2; exit 2; }
ln -sfn "/opt/node-v$OLD/bin/bp-tool" /usr/local/bin/bp-tool

# The web stand-in does not start on the version named in $WORK/sick.
cat > "$WORK/web.mjs" <<JS
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
if (existsSync("$WORK/sick") && readFileSync("$WORK/sick", "utf8").trim() === process.version) { console.error("does not start on " + process.version); process.exit(1); }
createServer((request, response) => response.end(JSON.stringify({ status: "ok" }))).listen(8787, "127.0.0.1");
JS
echo 'setInterval(() => {}, 60_000);' > "$WORK/helper.mjs"
for unit in boxpilot:web boxpilot-helper:helper; do
  printf '[Unit]\nDescription=BoxPilot stand-in (%s)\n[Service]\nExecStart=/usr/local/bin/node %s\nRestart=on-failure\nRestartSec=5\n' "${unit#*:}" "$WORK/${unit#*:}.mjs" > "/etc/systemd/system/${unit%%:*}.service"
done
printf '[Service]\nType=exec\nExecStart=/bin/sleep %%i\n' > /etc/systemd/system/boxpilot-run@.service
systemctl daemon-reload
systemctl start boxpilot-helper.service boxpilot.service
for _ in $(seq 20); do answers && break; sleep 0.5; done
check "both services run on $OLD" eval 'runs_on boxpilot.service $OLD && runs_on boxpilot-helper.service $OLD && answers'

section "1. $NEW is staged beside it"
task nodeStage "{\"version\":\"$NEW\"}" || record FAIL "the release could not be staged"
check "nothing moved yet" eval 'leads_to node $OLD && runs_on boxpilot.service $OLD && [ "$(state state)" = staged ]'
check "the global package came along" test -f "/opt/node-v$NEW/lib/node_modules/bp-tool/package.json"

section "2. The switch"
make_switch "$OLD"; note "exit $?, $(state state)"
check "it is recorded as done" eval '[ "$(state state)" = done ]'
check "node, npm, npx and the package's command lead to $NEW" eval 'leads_to node $NEW && leads_to npm $NEW && leads_to npx $NEW && leads_to bp-tool $NEW'
check "both services run on $NEW and answer" eval 'runs_on boxpilot.service $NEW && runs_on boxpilot-helper.service $NEW && answers'
check "the package's command runs on $NEW" eval '[ "$(bp-tool)" = "tool on v$NEW" ]'
check "$OLD is still here to go back to" test -x "/opt/node-v$OLD/bin/node"

section "3. A release BoxPilot does not start on ($NEXT)"
echo "v$NEXT" > "$WORK/sick"
task nodeStage "{\"version\":\"$NEXT\"}" || record FAIL "the release could not be staged"
make_switch "$NEW"; note "exit $?, $(state state): $(state reason)"
check "it is recorded as put back" eval '[ "$(state state)" = rolled-back ]'
check "every link leads to $NEW again" eval 'leads_to node $NEW && leads_to npm $NEW && leads_to bp-tool $NEW'
check "both services run on $NEW again and answer" eval 'runs_on boxpilot.service $NEW && runs_on boxpilot-helper.service $NEW && answers'
rm -f "$WORK/sick"

section "4. A BoxPilot update holds the lock"
task nodeStage "{\"version\":\"$NEXT\"}" >/dev/null || record FAIL "the release could not be staged again"
( flock -n 9 || exit 1; echo "pid=$$ ref=v9.9.9 started=now by=test" >&9; sleep 90 ) 9>/run/boxpilot-upgrade.lock &
HOLDER=$!
sleep 1
make_switch "$NEW"; code=$?; note "exit $code, $(state state): $(state reason)"
check "it stood aside, and says a BoxPilot update was running" eval '[ "$code" = 3 ] && [ "$(state state)" = postponed ] && [ "$(state reason)" = "a BoxPilot update was running" ]'
check "nothing moved" eval 'leads_to node $NEW && runs_on boxpilot.service $NEW'
refusal="$(task nodeStage "{\"version\":\"$NEXT\"}")"; note "$refusal"
check "a second Node.js update is refused meanwhile, naming the first" eval 'case "$refusal" in *"A BoxPilot update is running"*v9.9.9*) true ;; *) false ;; esac'
kill "$HOLDER" 2>/dev/null; pkill -P "$HOLDER" 2>/dev/null; wait "$HOLDER" 2>/dev/null

section "5. A root task is still running"
task nodeStage "{\"version\":\"$NEXT\"}" >/dev/null || record FAIL "the release could not be staged again"
systemctl start boxpilot-run@12.service
before="$(date +%s)"
make_switch "$NEW"; note "exit $?, $(state state) after $(( $(date +%s) - before )) s"
check "it waited for the task, then switched" eval '[ $(( $(date +%s) - before )) -ge 10 ] && [ "$(state state)" = done ] && runs_on boxpilot.service $NEXT'
check "the installer's own and the one before are both kept" eval 'test -x "/opt/node-v$OLD/bin/node" && test -x "/opt/node-v$NEW/bin/node"'

section "Result"
printf '%s' "$RESULTS"
[ "$FAILURES" -eq 0 ] || { echo "$FAILURES failed"; journalctl --no-pager -n 60 -u 'boxpilot*' || true; exit 1; }
echo "all passed"
