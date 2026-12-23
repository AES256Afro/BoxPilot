/**
 * A first read of a committed-secret alert from where it was found, never from its value (the audit
 * asks GitHub to hide values and never holds one). A key that sits only in a scanner's ignore list,
 * in tests, in examples or in vendored code is most likely not a live key of the owner's. So is one
 * that came with someone else's commit into a fork; in the owner's own repository a coding agent, a
 * bot or a collaborator commits the owner's keys too, so there the author only backs up the place.
 * GitHub's own validity check wins over all of that: a key GitHub found still working is always
 * treated as real.
 */

/** The most locations the audit reads of one alert. As many as this may mean there are more. */
export const locationLimit = 100;

/** Files that list secrets on purpose so a scanner skips them. */
const ignoreListFile = /(^|\/)(\.?gitleaks(\.toml)?|\.gitleaksignore|\.secrets\.baseline|\.trufflehogignore|trufflehog[^/]*\.ya?ml|\.?gitguardian\.ya?ml|\.secretlintrc[^/]*|\.talismanrc|\.ggignore)$/i;
const testDir = /(^|\/)(tests?|__tests__|spec|specs|fixtures?|__fixtures__|testdata|test-data|__mocks__|mocks?|e2e|cypress|playwright)\//i;
const testFile = /(^|\/)([^/]+[._-](test|spec)\.[a-z0-9]+|test_[^/]+\.py|[^/]+_test\.(go|py|rb|exs?)|conftest\.py)$/i;
// Not docs or READMEs: a real key pasted into a README is a real leak.
const exampleDir = /(^|\/)(examples?|samples?|demos?)\//i;
const exampleFile = /(^|\/)([^/]+\.(example|sample|template|dist)|\.env\.(example|sample|template|dist))$/i;
const vendorDir = /(^|\/)(vendor|vendored|node_modules|third[_-]party|external|bower_components|site-packages)\//i;

/** @param {string} path */
function placeOf(path) {
  if (ignoreListFile.test(path)) return "ignore-list";
  if (vendorDir.test(path)) return "vendored";
  if (testDir.test(path) || testFile.test(path)) return "test";
  if (exampleDir.test(path) || exampleFile.test(path)) return "example";
  return null;
}

const placeReason = {
  "ignore-list": "it is in a secret scanner's ignore list, which names keys the scanner should skip",
  vendored: "it is in vendored code, copied from another project",
  test: "it is in a test or fixture file",
  example: "it is in an example or template file",
};

/**
 * @param {{ validity?: string | null, locations?: Array<{ path: string | null, line: number | null }> | null, addedBy?: string | null }} alert
 * @param {{ owner?: string | null, fork?: boolean }} [context] the login that owns the repository, when it is a person's own
 * @returns {{ verdict: "likely-false-positive" | "real" | "unknown", reasons: string[], places: string[], resolution: "used_in_tests" | "false_positive" | null }}
 */
export function triageSecret(alert, { owner = null, fork = false } = {}) {
  const known = Array.isArray(alert.locations) ? alert.locations : [];
  const locations = known.filter((location) => location.path);
  // An issue or a comment has no path, and a full page may not be all of them: neither is harmless.
  const allPlaces = known.length === locations.length && known.length < locationLimit;
  const places = locations.map((location) => `${location.path}${location.line ? `:${location.line}` : ""}`);
  if (alert.validity === "active") return { verdict: "real", reasons: ["GitHub checked it and it still works"], places, resolution: null };

  const kinds = locations.map((location) => placeOf(/** @type {string} */ (location.path)));
  const reasons = [];
  // Every place must be harmless: one copy in real code is enough to make it worth rotating.
  if (allPlaces && kinds.length && kinds.every(Boolean)) reasons.push(...new Set(kinds.map((kind) => placeReason[/** @type {string} */ (kind)])));
  const byOther = Boolean(owner && alert.addedBy && alert.addedBy.toLowerCase() !== owner.toLowerCase());
  if (byOther && (fork || reasons.length)) reasons.push(`it came in with a commit by ${alert.addedBy}, so it is someone else's key, not yours`);
  if (!reasons.length) return { verdict: "unknown", reasons: [], places, resolution: null };
  if (alert.validity === "inactive") reasons.push("GitHub reports it no longer works");
  const resolution = kinds.length && kinds.every((kind) => kind === "test") ? "used_in_tests" : "false_positive";
  return { verdict: "likely-false-positive", reasons, places, resolution };
}
