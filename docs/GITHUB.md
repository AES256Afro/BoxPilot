# GitHub provenance

The GitHub page is a credential-free read-only view of one fixed public repository:

- `AES256Afro/BoxPilot`

The service uses GitHub's public REST API without an authorization header. GitHub documents that public resources and the latest-release endpoint can be requested without authentication:

- [GitHub REST API rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
- [GitHub release endpoints](https://docs.github.com/en/rest/releases/releases)
- [GitHub commit endpoints](https://docs.github.com/en/rest/commits/commits)

## Data collected

For that repository, BoxPilot retains only the current response in a 15-minute in-memory cache and returns sanitized fields:

- Public repository identity, default branch, archived state, and last push time
- Default-branch head SHA and GitHub-reported verification result
- Latest release tag, publication time, target, and immutable flag when a release exists
- Release-tag commit SHA and GitHub-reported verification result
- Up to 16 asset names, content types, byte counts, and valid `sha256:` digests reported by GitHub

Commit author email, committer email, raw signature, signed payload, release body, asset download URL, owner profile, and arbitrary API response fields are discarded. Responses are limited to 512 KiB and six seconds. When one of the requests fails, the page says so and still shows what the others returned.

## Trust boundary

GitHub's `verified` field means GitHub reports that commit verification succeeded. It does not mean BoxPilot independently verified the signature. A GitHub-reported asset digest is also metadata only. BoxPilot has not verified that digest until a future adapter downloads the exact bytes to a confined staging path and computes SHA-256 locally.

## The GitHub page does not

- Accept or store a GitHub token
- Query an operator-supplied owner, repository, ref, URL, or API path
- Clone a repository or download source or release assets
- Write to a repository, issue, pull request, release, branch, or Actions workflow
- Configure a webhook or GitHub App
- Claim that a GitHub release is safe, compatible, backed up, restorable, or deployable

Updating BoxPilot is done from *System → BoxPilot update*; what an update checks before it builds is under [Signed releases](#signed-releases).

Private repositories and repository write capabilities require a separate encrypted credential design and are not implied by this foundation.

## Signed releases

The catalog, and all of BoxPilot, reaches a server inside a release. By default an update builds
whatever commit the release tag points at, so the GitHub account is the whole trust boundary. To
move it to a key only you hold:

1. Sign tags with an SSH key: `git config gpg.format ssh` and
   `git config user.signingkey ~/.ssh/id_ed25519.pub` (a hardware-backed `sk-ssh-ed25519` key works).
2. Cut releases with `git tag -s vX.Y.Z -m vX.Y.Z` instead of `git tag vX.Y.Z`, then push the tag.
3. On each server: System → BoxPilot update → **Release key…**, paste the public key line, and
   approve (high risk: password and the words typed out).

From then on the upgrade script fetches the tag with git and runs `git verify-tag` against that key
(`/var/lib/boxpilot-managed/release-signers`, git's allowed-signers format). An unsigned tag, a lightweight
tag, one signed with another key, a PGP signature, an old signed tag published again under a newer
name, a tree whose version is not the tag's, or one that no longer points at the commit you reviewed
stops the update before anything changes, and the update log says which. The key file must be
root's and writable by nobody else. An update run by hand
(`sudo sh scripts/boxpilot-upgrade.sh v1.2.3`) checks the same way; it has to name a tag.

### The prebuilt tree

Each release also carries `boxpilot-X.Y.Z.tar.gz`: the commit's files, the built `dist/`, the
production dependencies and a `release.json` naming the version and commit, built and tested by
the release workflow (`scripts/boxpilot-release-tarball.sh`), with its `.sha256` beside it. An
update of a release tag uses it in place of a build when it matches its checksum, the tag's version
and the commit the System page reviewed, and holds only files and folders inside itself; anything
else is said in the update log and the tag is built from source as before. `BOXPILOT_PREBUILT=0`
always builds from source.

With a release key set, the tree is used only with a `.sig` that key made in the `boxpilot-release`
namespace (a tag's signature is in the `git` namespace and does not count); without one the signed
tag is built from source. To sign a release's tree on your own machine:

    gh release download vX.Y.Z --pattern 'boxpilot-*.tar.gz'
    ssh-keygen -Y sign -f ~/.ssh/id_ed25519 -n boxpilot-release boxpilot-X.Y.Z.tar.gz
    gh release upload vX.Y.Z boxpilot-X.Y.Z.tar.gz.sig

The workflow signs it itself when the repository has a `BOXPILOT_RELEASE_SIGNING_KEY` secret (an
SSH private key with no passphrase). That key is only as safe as the GitHub account, which is the
boundary a release key is there to move: keep the one a server trusts off GitHub.

### The list of newer app versions

Servers read `catalog-pins.json` from the branch `catalog-pins` every hour, so an app's new version is
offered before BoxPilot's next release (ADR-023). The Catalog pins workflow writes it from `main` and
signs it with the same `BOXPILOT_RELEASE_SIGNING_KEY` secret, in the `boxpilot-catalog` namespace. Add
the secret under
[Settings → Secrets and variables → Actions](https://github.com/AES256Afro/BoxPilot/settings/secrets/actions).

A server with a release key set takes the list only with that key's signature. When the key is kept
off GitHub, as recommended above, there is no such list: Updates holds "Newer app versions" back, and
those servers get new app versions with BoxPilot's own updates, as before.
