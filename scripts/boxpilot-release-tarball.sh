#!/bin/sh
# Build a release's prebuilt tree (M62) from a checkout that has run `npm ci` and `npm run build`:
#
#   sh scripts/boxpilot-release-tarball.sh OUT-DIR
#
# Writes OUT-DIR/boxpilot-<version>.tar.gz: the commit's own files, the built dist/, the production
# dependencies and a release.json naming the version and commit, which the upgrade script checks
# against the commit the System page reviewed. Beside it go the .sha256 and, when
# BOXPILOT_RELEASE_SIGNING_KEY holds an SSH private key, an SSH signature (.sig) in the
# boxpilot-release namespace. A server with a release key set uses the tree only when that key signed
# it: to keep that guarantee independent of the GitHub account, sign on your own machine instead and
# upload the .sig to the release (docs/GITHUB.md).
set -eu

out="${1:?usage: sh scripts/boxpilot-release-tarball.sh OUT-DIR}"
root="$(cd "$(dirname "$0")/.." && pwd)"
version="$(node -p 'require(process.argv[1]).version' "${root}/package.json")"
commit="$(git -C "$root" rev-parse HEAD)"
[ -f "${root}/dist/index.html" ] || { echo "no dist/index.html: run npm run build first" >&2; exit 1; }
# The tree is the commit plus what the build made: a change git does not have would ship unseen.
[ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ] || { echo "the checkout differs from ${commit}; commit or discard the changes first" >&2; exit 1; }

tree="$(mktemp -d)"
trap 'rm -rf "$tree" "${tree}.key"' EXIT
git -C "$root" archive --format=tar HEAD | tar -x -C "$tree"
# The repository's own links (CLAUDE.md is AGENTS.md, for coding agents) are nothing the server
# reads, and the upgrade script refuses an archive holding any link, so they are left out. Any other
# link still stops the build below.
git -C "$root" ls-files -s | awk -F '\t' '{ split($1, meta, " "); if (meta[1] == "120000") print $2 }' | while IFS= read -r link; do
  rm -f "${tree}/${link}"
done
cp -R "${root}/dist" "${tree}/dist"
(cd "$tree" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
# The links npm makes for command-line tools: the server runs none of them, and the upgrade script
# refuses an archive holding any link.
rm -rf "${tree}/node_modules/.bin"
if [ -n "$(find "$tree" -type l -print -quit)" ]; then
  echo "the tree holds a link, which the upgrade script would refuse: $(find "$tree" -type l -print -quit)" >&2
  exit 1
fi
printf '{"version":"%s","commit":"%s"}\n' "$version" "$commit" > "${tree}/release.json"

mkdir -p "$out"
asset="boxpilot-${version}.tar.gz"
# GNU tar on the release runner: names sorted, root's numeric owner and the commit's time, so two
# builds of one commit differ only where npm's install does.
if tar --version 2>/dev/null | grep -q GNU; then
  set -- --sort=name --owner=0 --group=0 --numeric-owner --mtime="@$(git -C "$root" log -1 --format=%ct)"
else
  set --
fi
tar -c -f - -C "$tree" "$@" . | gzip -n -9 > "${out}/${asset}"
if command -v sha256sum >/dev/null 2>&1; then
  (cd "$out" && sha256sum "$asset" > "${asset}.sha256")
else
  (cd "$out" && shasum -a 256 "$asset" > "${asset}.sha256")
fi

if [ -n "${BOXPILOT_RELEASE_SIGNING_KEY:-}" ]; then
  (umask 077 && printf '%s\n' "$BOXPILOT_RELEASE_SIGNING_KEY" > "${tree}.key")
  rm -f "${out}/${asset}.sig"
  ssh-keygen -Y sign -q -f "${tree}.key" -n boxpilot-release "${out}/${asset}"
  rm -f "${tree}.key"
  echo "signed ${asset}"
fi
echo "built ${out}/${asset} (BoxPilot ${version}, ${commit})"
