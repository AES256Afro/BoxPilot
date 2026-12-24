/**
 * What an image reference says. No package behind it: the root tasks load it, and they run where
 * node_modules may not be (scripts/boxpilot-run.test.mjs).
 */

/**
 * An image reference's repository, as Docker resolves it: `nginx:1.27` is
 * docker.io/library/nginx, a tag or digest does not count, case does not count.
 */
export function imageRepository(reference) {
  let ref = String(reference ?? "").trim();
  const at = ref.indexOf("@");
  if (at >= 0) ref = ref.slice(0, at);
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  if (colon > slash) ref = ref.slice(0, colon);
  const parts = ref.split("/").filter(Boolean);
  let registry = "docker.io";
  if (parts.length > 1 && (/[.:]/.test(parts[0]) || parts[0] === "localhost")) registry = parts.shift();
  if (registry === "index.docker.io" || registry === "registry-1.docker.io") registry = "docker.io";
  if (registry === "docker.io" && parts.length === 1) parts.unshift("library");
  return `${registry}/${parts.join("/")}`.toLowerCase();
}

const tagPattern = /^(?:version-)?v?(\d+(?:\.\d+){1,3})(.*)$/;
/** What a packager adds for the same release: linuxserver's build, Alpine's revision, a commit. */
const buildPattern = /(?:-ls\d+|-r\d+|-[0-9a-f]{7,})+$/;

/**
 * The version numbers of two images of one repository and one tag style, and whether the second is
 * the older; null when their tags do not say.
 */
export function compareImages(from, to) {
  const [before, after] = [imageParts(from), imageParts(to)];
  const [one, two] = [before.tag, after.tag].map((tag) => tagPattern.exec(tag ?? ""));
  if (before.repository !== after.repository || !one || !two || one[2].replace(buildPattern, "") !== two[2].replace(buildPattern, "")) return null;
  return { from: one[1], to: two[1], older: one[1].localeCompare(two[1], "en", { numeric: true }) > 0 };
}

/** The repository and tag of an image: `ghcr.io/owner/app:1.2@sha256:…` is `ghcr.io/owner/app` and `1.2`. */
export function imageParts(reference) {
  const name = String(reference ?? "").replace(/@sha256:[a-f0-9]+$/, "");
  const colon = name.indexOf(":", name.lastIndexOf("/") + 1);
  return colon === -1 ? { repository: name, tag: null } : { repository: name.slice(0, colon), tag: name.slice(colon + 1) };
}
