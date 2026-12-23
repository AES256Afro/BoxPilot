/**
 * Catalog manifest schema (v2). A manifest describes one installable Docker application
 * declaratively; the generic deployer (server/app-helper.mjs) turns it into a compose project.
 * Validation is strict: unknown keys are errors so typos never silently deploy something else.
 */
import { posix } from "node:path";
import { isBackupDestinationPath } from "../backup-mount.mjs";

const idPattern = /^[a-z0-9][a-z0-9-]{1,62}$/;
const imagePattern = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9_.-]{1,128})?(?:@sha256:[a-f0-9]{64})?$/;
/** An image repository alone (a registry may carry a port): no tag, no digest. */
const repositoryPattern = /^[a-z0-9][a-z0-9._-]*(?::[0-9]{1,5})?(?:\/[a-z0-9][a-z0-9._-]*)*$/;
// Upstream images pick their own names and not all of them shout: Tdarr reads `serverIP` and
// `internalNode`. The rule is only that a name is a plausible identifier, not that it is upper
// case, so that a manifest never has to lie about what the image actually looks for.
const envNamePattern = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const keyPattern = /^[a-z][a-z0-9-]{0,31}$/;
const containerPathPattern = /^\/[^\0]*$/;
const relativePathPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// "/mnt/../home/admin/.ssh" passes a prefix test for /mnt and mounts an admin's keys (M94). A
// manifest's host path is held to the rule resolveValues applies to a folder the owner picks.
const cleanHostPath = (hostPath) => hostPath.replace(/\/+$/, "").split("/").every((segment, index) => index === 0 || (segment !== "" && segment !== "." && segment !== ".."));

export const exposures = Object.freeze(["loopback", "lan"]);
/**
 * Where an installed app's ports are published, chosen by the owner rather than the manifest.
 *
 * "lan" binds them on the LAN address, so anything on the home network can reach them — subject to
 * the firewall, which is the only thing standing in the way. "tailnet" binds them to loopback, so
 * the only way in is Tailscale Serve, which authenticates before anything reaches the app. That
 * matters for the several catalog apps that have no login of their own.
 */
export const appExposures = Object.freeze(["lan", "tailnet"]);
/** An action on an installed app's sheet: a registered operation that takes only the app's id. */
const operationIdPattern = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;
/**
 * How an app attaches to the network, when the owner is allowed to choose.
 *
 * "bridge" is the default: the container has its own address behind Docker's NAT, and BoxPilot
 * publishes the ports it needs. Isolated, but every client that reaches a published port arrives
 * wearing the bridge gateway's address — so an app like Pi-hole sees the whole house as one
 * client. "host" drops that NAT: the container shares the host's network stack, sees each device's
 * real address, and can read MAC addresses and names. The cost is isolation — its ports are the
 * host's ports — so it is offered only where it earns its keep, and never with a VPN sidecar,
 * whose whole point is a separate namespace.
 */
export const networkModeChoices = Object.freeze(["bridge", "host"]);
/**
 * What becomes of one port when the owner picks "tailnet" for the whole app.
 *
 * Not every port can go through Tailscale Serve, which terminates HTTPS and proxies HTTP. Binding
 * them all to loopback and serving one of them — which is what this did at first — quietly broke
 * the other half of every app that speaks more than one protocol: Syncthing stopped syncing,
 * Forgejo stopped accepting git over SSH, Pi-hole stopped answering the house's DNS, and each of
 * them still reported success.
 *
 *   serve      — an HTTP port. Bound to loopback; Tailscale Serve fronts it over HTTPS and
 *                authenticates the visitor before the app sees the request.
 *   address    — speaks something other than HTTP. Bound to this server's tailnet address, so it
 *                is reachable from the tailnet and nowhere else. Membership is the authentication.
 *   unchanged  — serves the home network by design (DNS on 53, discovery broadcasts). Keeps its
 *                LAN binding whatever the app-level choice is, because moving it breaks the house.
 */
export const portTailnetModes = Object.freeze(["serve", "address", "unchanged"]);
// http (M59): steady like "running", then an answer from the app's own web port, for the images
// that ship no health check of their own. Any answer under 500 counts: a sign-in page's 401 or a
// redirect is the app up, a 502 from a proxy in front of a dead backend is not.
export const healthKinds = Object.freeze(["running", "healthcheck", "http"]);
export const envTypes = Object.freeze(["string", "password", "number", "boolean", "timezone", "path"]);

/**
 * A real time zone, not merely a string shaped like one. The pattern alone accepted
 * `American/Chicago`, which looks exactly like Region/City: the app took it, crashed on every start,
 * and the settings change rolled back after a 90 MB checkpoint and five restarts to learn what the
 * formatter answers for free. The shape check stays first, so nothing wild reaches ICU, and the
 * formatter is the authority rather than `Intl.supportedValuesOf`, which omits the `Etc/UTC` the
 * catalog itself defaults to.
 */
export function isKnownTimeZone(value) {
  if (typeof value !== "string" || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
/**
 * Where a setting's choices come from when they are not fixed in the manifest. "ollama-models":
 * the models downloaded in this server's installed model runners (apps with `modelRunner`), read
 * when the form opens. The value stays free text on the server, because a model removed later must
 * not make the app's stored settings invalid on update, restore or rollback.
 */
export const envOptionSources = Object.freeze(["ollama-models"]);
export const riskTiers = Object.freeze(["low", "medium", "high"]);

/** Seconds in a `30s` / `2m` stop grace period; NaN for anything else. */
function stopGraceSeconds(text) {
  const match = /^(\d+)([sm])$/.exec(text);
  return match ? Number(match[1]) * (match[2] === "m" ? 60 : 1) : NaN;
}

/** The longest stop grace period a manifest may ask for. */
const longestStopGraceSeconds = 600;
/** What Docker needs past the grace period itself: to act on it, kill what outstayed it, and stop a sidecar after the app. */
const stopMarginMs = 60_000;
/**
 * How long BoxPilot waits for `docker compose stop` (or `down`, `restart`) on an app: its own stop grace period
 * and a margin, never less than `floorMs`. A wait that ended when the grace period did cut the command off at the
 * instant Docker was about to kill the container itself, and reported a stop that was a moment from done as failed.
 */
export function stopBudgetMs(manifest, floorMs = 120_000) {
  const grace = stopGraceSeconds(String(manifest?.stopGracePeriod ?? ""));
  return Math.max(floorMs, Number.isFinite(grace) ? grace * 1000 + stopMarginMs : 0);
}
/** The same for the slowest app a manifest can describe, for a budget set before the app is known. */
export const longestStopBudgetMs = longestStopGraceSeconds * 1000 + stopMarginMs;

function fail(errors, path, message) { errors.push(`${path}: ${message}`); }

/**
 * The secret settings a command line names. Compose fills ${NAME}, ${NAME:-x} and $NAME in from the
 * project's .env before the container starts, and a value on a command line sits in
 * /proc/<pid>/cmdline, which every process on the server can read; the environment cannot be read
 * that way. `$$` is compose's literal dollar sign, not a reference.
 */
function secretsOnCommandLine(command, secretNames) {
  const found = new Set();
  for (const part of Array.isArray(command) ? command : []) {
    if (typeof part !== "string") continue;
    for (const match of part.matchAll(/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
      const name = match[1] ?? match[2];
      if (name && secretNames.has(name)) found.add(name);
    }
  }
  return [...found];
}
function isObject(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }
/** The value of one of a setting's options, written as the value itself or as { value, label, hint }. */
function optionValue(option) { return typeof option === "string" ? option : String(option?.value ?? ""); }
/** What to call each option, for a setting whose manifest names any of them; null when the values are the names. */
function optionLabelsOf(options) {
  if (!Array.isArray(options) || options.every((option) => typeof option === "string")) return null;
  return options.map((option) => (typeof option === "string"
    ? { value: option, label: option, hint: null }
    : { value: optionValue(option), label: String(option.label ?? option.value ?? ""), hint: typeof option.hint === "string" ? option.hint : null }));
}
function checkKeys(errors, path, value, allowed, required = []) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(errors, `${path}.${key}`, "is not a recognised field");
  for (const key of required) if (!(key in value)) fail(errors, `${path}.${key}`, "is required");
}

/**
 * Whether an app keeps anything an app backup archives (M36): a volume of its own marked for backup,
 * or a sidecar's. The sidecars were left out, so Immich - whose photo library is a host folder kept
 * out of backups on purpose, and whose database lives in its postgres sidecar - counted as having
 * nothing to back up, and was never reported as unprotected however long it went without a backup.
 */
export function keepsBackupData(manifest) {
  if ((manifest?.volumes ?? []).some((volume) => volume.backup && (volume.path || volume.hostPath))) return true;
  return (manifest?.sidecars ?? []).some((sidecar) => (sidecar.volumes ?? []).some((volume) => volume.backup && volume.path));
}

export function validateManifest(raw) {
  const errors = [];
  if (!isObject(raw)) return { manifest: null, errors: ["manifest: must be a mapping"] };
  checkKeys(errors, "manifest", raw, ["schemaVersion", "id", "name", "category", "description", "website", "icon", "risk", "image", "ports", "volumes", "env", "health", "capabilities", "devices", "extraHosts", "command", "user", "network", "notes", "uninstall", "sidecars", "setup", "networkVia", "sysctls", "shmSize", "optionalDevices", "signIn", "networkModes", "modelRunner", "connections", "files", "usesVpnProfile", "gpu", "defaultExposure", "actions", "publicHostname", "stopGracePeriod"], ["schemaVersion", "id", "name", "category", "description", "image"]);
  if (raw.schemaVersion !== 2) fail(errors, "manifest.schemaVersion", "must be 2");
  // defaultExposure: who can reach the app when the owner installs it without choosing. "tailnet"
  // binds its web ports to 127.0.0.1 and publishes them with Tailscale Serve (HTTPS, a real
  // certificate); for an app that must never face the home network by default. The owner can still
  // change it on the app's Reach tab.
  if (raw.defaultExposure !== undefined && !appExposures.includes(raw.defaultExposure)) fail(errors, "manifest.defaultExposure", `must be one of ${appExposures.join(", ")}`);
  if (raw.defaultExposure === "tailnet" && raw.network === "host") fail(errors, "manifest.defaultExposure", "cannot be tailnet for a host-network app: it publishes no ports to bind to this server");
  // actions: buttons on an installed app's sheet, each a registered operation run with { id }
  // (Zulip's "Create your organization"). The operation's own tier and role decide the approval.
  if (raw.actions !== undefined) {
    if (!Array.isArray(raw.actions) || raw.actions.length > 4) fail(errors, "manifest.actions", "must list up to 4 actions");
    else {
      const actionIds = new Set();
      raw.actions.forEach((action, index) => {
        const path = `manifest.actions[${index}]`;
        if (!isObject(action)) return fail(errors, path, "must be a mapping");
        checkKeys(errors, path, action, ["id", "label", "description", "operation"], ["id", "label", "operation"]);
        if (typeof action.id !== "string" || !keyPattern.test(action.id) || actionIds.has(action.id)) fail(errors, `${path}.id`, "must be a unique short slug"); else actionIds.add(action.id);
        if (typeof action.label !== "string" || !action.label.trim() || action.label.length > 60) fail(errors, `${path}.label`, "must be a short string");
        if (action.description !== undefined && !(typeof action.description === "string" && action.description.length <= 600)) fail(errors, `${path}.description`, "must be a string of at most 600 characters");
        if (typeof action.operation !== "string" || !operationIdPattern.test(action.operation)) fail(errors, `${path}.operation`, "must be a registered operation id");
      });
    }
  }
  // Docker gives a container 64 MB of shared memory. Anything decoding video wants far more, and
  // runs out in ways that look like the app is broken rather than out of a resource.
  // `gpu: optional`: use an NVIDIA GPU when the server has one set up for Docker (driver + NVIDIA
  // Container Toolkit), and run on the CPU otherwise. Never a reason not to install.
  if (raw.gpu !== undefined && raw.gpu !== "optional") fail(errors, "manifest.gpu", "must be optional");
  if (raw.shmSize !== undefined && !(typeof raw.shmSize === "string" && /^[1-9][0-9]{0,4}[mg]$/.test(raw.shmSize))) fail(errors, "manifest.shmSize", "must look like 256m or 1g");
  // Docker gives a stopping container 10 seconds before it is killed. An app that has to write out
  // or unload something large (a model engine freeing tens of GB) is killed mid-way at that
  // default, which looks like a crash on the next start. Up to 10 minutes.
  if (raw.stopGracePeriod !== undefined && !(typeof raw.stopGracePeriod === "string" && /^(?:[1-9][0-9]{0,2}s|[1-9]0?m)$/.test(raw.stopGracePeriod) && stopGraceSeconds(raw.stopGracePeriod) <= longestStopGraceSeconds)) fail(errors, "manifest.stopGracePeriod", "must look like 30s or 2m, at most 10m");
  // usesVpnProfile: the app can be routed through the one shared VPN profile instead of its own
  // connection. It needs a networkVia sidecar (a Gluetun container) for the profile to configure.
  if (raw.usesVpnProfile !== undefined && typeof raw.usesVpnProfile !== "boolean") fail(errors, "manifest.usesVpnProfile", "must be boolean");
  if (raw.usesVpnProfile === true && raw.networkVia === undefined) fail(errors, "manifest.usesVpnProfile", "needs a networkVia sidecar to route through");
  if (typeof raw.id !== "string" || !idPattern.test(raw.id)) fail(errors, "manifest.id", "must be a short lower-case slug");
  for (const field of ["name", "category", "description"]) if (typeof raw[field] !== "string" || !raw[field].trim() || raw[field].length > 400) fail(errors, `manifest.${field}`, "must be a non-empty string");
  if (raw.website !== undefined && !(typeof raw.website === "string" && /^https:\/\/[^\s]+$/.test(raw.website))) fail(errors, "manifest.website", "must be an https URL");
  if (raw.icon !== undefined && !(typeof raw.icon === "string" && raw.icon.length <= 8)) fail(errors, "manifest.icon", "must be a short emoji/text");
  if (raw.risk !== undefined && !riskTiers.includes(raw.risk)) fail(errors, "manifest.risk", `must be one of ${riskTiers.join(", ")}`);
  if (raw.notes !== undefined && typeof raw.notes !== "string") fail(errors, "manifest.notes", "must be a string");
  // publicHostname: which setting holds the app's public address (a URL or a name), so the Hosted
  // domains page can watch it once the app is installed with one. Never a secret setting.
  if (raw.publicHostname !== undefined) {
    if (!isObject(raw.publicHostname)) fail(errors, "manifest.publicHostname", "must be a mapping with env");
    else {
      checkKeys(errors, "manifest.publicHostname", raw.publicHostname, ["env"], ["env"]);
      const named = (Array.isArray(raw.env) ? raw.env : []).find((entry) => isObject(entry) && entry.name === raw.publicHostname.env);
      if (typeof raw.publicHostname.env !== "string" || !named) fail(errors, "manifest.publicHostname.env", "must name one of the manifest's env settings");
      else if (named.type === "password" || named.secret === true) fail(errors, "manifest.publicHostname.env", "must not name a secret setting");
    }
  }
  if (raw.command !== undefined && !(Array.isArray(raw.command) && raw.command.every((part) => typeof part === "string"))) fail(errors, "manifest.command", "must be an array of strings");
  if (raw.user !== undefined && !(typeof raw.user === "string" && /^[0-9]{1,6}(:[0-9]{1,6})?$/.test(raw.user))) fail(errors, "manifest.user", "must be uid or uid:gid");
  if (raw.network !== undefined && !["bridge", "host"].includes(raw.network)) fail(errors, "manifest.network", "must be bridge or host");
  if (raw.uninstall !== undefined) {
    if (!isObject(raw.uninstall)) fail(errors, "manifest.uninstall", "must be a mapping");
    else checkKeys(errors, "manifest.uninstall", raw.uninstall, ["note"]);
  }

  // image
  if (!isObject(raw.image)) fail(errors, "manifest.image", "must be a mapping");
  else {
    checkKeys(errors, "manifest.image", raw.image, ["reference", "version", "formerRepositories", "releaseNotes"], ["reference"]);
    // M59: where this version's release notes are, {version} standing for image.version. Shown in
    // the update preview, and read there when it is a GitHub release page.
    if (raw.image.releaseNotes !== undefined && !(typeof raw.image.releaseNotes === "string" && raw.image.releaseNotes.length <= 300 && /^https:\/\/[^\s"'<>]+$/.test(raw.image.releaseNotes) && (!raw.image.releaseNotes.includes("{version}") || typeof raw.image.version === "string"))) fail(errors, "manifest.image.releaseNotes", "must be an https URL, with {version} only when image.version is given");
    if (typeof raw.image.reference !== "string" || !imagePattern.test(raw.image.reference)) fail(errors, "manifest.image.reference", "must be a valid image reference (repo[:tag][@sha256:digest])");
    if (raw.image.version !== undefined && typeof raw.image.version !== "string") fail(errors, "manifest.image.version", "must be a string");
    // Where the app's image used to come from: a backup or rollback taken before it moved names the
    // old repository, and still counts as the catalog's image. Repositories only, no tag or digest.
    if (raw.image.formerRepositories !== undefined && !(Array.isArray(raw.image.formerRepositories) && raw.image.formerRepositories.length <= 8 && raw.image.formerRepositories.every((entry) => typeof entry === "string" && repositoryPattern.test(entry)))) fail(errors, "manifest.image.formerRepositories", "must be a list of up to 8 image repositories, without a tag or digest");
  }

  // ports
  const ports = Array.isArray(raw.ports) ? raw.ports : raw.ports === undefined ? [] : (fail(errors, "manifest.ports", "must be a list"), []);
  const portIds = new Set();
  // What this app connects TO, declared by the consumer: Sonarr names qBittorrent as its
  // download client, Prowlarr names Sonarr and Radarr. The card turns these into wiring lines
  // with real addresses, in both directions, instead of six tabs of copy-paste archaeology.
  const connections = raw.connections === undefined ? [] : raw.connections;
  if (!Array.isArray(connections) || connections.length > 8) fail(errors, "manifest.connections", "must list up to 8 connections");
  else connections.forEach((connection, index) => {
    const path = `manifest.connections[${index}]`;
    if (!isObject(connection)) return fail(errors, path, "must be a mapping");
    checkKeys(errors, path, connection, ["app", "role", "where", "note"], ["app", "role", "where"]);
    if (typeof connection.app !== "string" || !/^[a-z0-9][a-z0-9-]{1,62}$/.test(connection.app)) fail(errors, `${path}.app`, "must name a catalog app");
    if (typeof connection.role !== "string" || !connection.role.length || connection.role.length > 60) fail(errors, `${path}.role`, "must be a short phrase");
    if (typeof connection.where !== "string" || !connection.where.length || connection.where.length > 160) fail(errors, `${path}.where`, "must say where in this app's own settings");
    if (connection.note !== undefined && (typeof connection.note !== "string" || connection.note.length > 300)) fail(errors, `${path}.note`, "must be a sentence");
  });

  ports.forEach((port, index) => {
    const path = `manifest.ports[${index}]`;
    if (!isObject(port)) return fail(errors, path, "must be a mapping");
    checkKeys(errors, path, port, ["id", "label", "container", "host", "protocol", "exposure", "fixed", "tailnet", "containerFollowsHost"], ["id", "container"]);
    if (typeof port.id !== "string" || !keyPattern.test(port.id) || portIds.has(port.id)) fail(errors, `${path}.id`, "must be a unique short slug"); else portIds.add(port.id);
    if (!Number.isInteger(port.container) || port.container < 1 || port.container > 65535) fail(errors, `${path}.container`, "must be a port number");
    if (port.host !== undefined && (!Number.isInteger(port.host) || port.host < 1 || port.host > 65535)) fail(errors, `${path}.host`, "must be a port number");
    if (port.protocol !== undefined && !["tcp", "udp"].includes(port.protocol)) fail(errors, `${path}.protocol`, "must be tcp or udp");
    if (port.exposure !== undefined && !exposures.includes(port.exposure)) fail(errors, `${path}.exposure`, `must be one of ${exposures.join(", ")}`);
    if (port.tailnet !== undefined && !portTailnetModes.includes(port.tailnet)) fail(errors, `${path}.tailnet`, `must be one of ${portTailnetModes.join(", ")}`);
    if (port.tailnet === "serve" && port.protocol === "udp") fail(errors, `${path}.tailnet`, "cannot be serve: Tailscale Serve speaks TCP");
    if (port.fixed !== undefined && typeof port.fixed !== "boolean") fail(errors, `${path}.fixed`, "must be boolean");
    // Some apps validate the browser's Host header against their own listening port (qBittorrent),
    // so a remapped port gets every request refused. This makes the container listen on whatever
    // host port the owner picked; `container` remains the app's default for the form's first offer.
    if (port.containerFollowsHost !== undefined && typeof port.containerFollowsHost !== "boolean") fail(errors, `${path}.containerFollowsHost`, "must be boolean");
    if (port.label !== undefined && typeof port.label !== "string") fail(errors, `${path}.label`, "must be a string");
  });

  // volumes
  const volumes = Array.isArray(raw.volumes) ? raw.volumes : raw.volumes === undefined ? [] : (fail(errors, "manifest.volumes", "must be a list"), []);
  const volumeIds = new Set();
  volumes.forEach((volume, index) => {
    const path = `manifest.volumes[${index}]`;
    if (!isObject(volume)) return fail(errors, path, "must be a mapping");
    checkKeys(errors, path, volume, ["id", "label", "container", "path", "hostPath", "readOnly", "backup", "configurable", "description", "subdirectories"], ["id", "container"]);
    // The folder layout an app expects (torrents/, tv/) can be promised by the manifest and
    // created at install time, instead of every app failing its first write differently.
    if (volume.subdirectories !== undefined) {
      if (!Array.isArray(volume.subdirectories) || volume.subdirectories.length > 8 || !volume.subdirectories.every((name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name))) {
        fail(errors, `${path}.subdirectories`, "must list up to 8 plain folder names");
      }
    }
    if (typeof volume.id !== "string" || !keyPattern.test(volume.id) || volumeIds.has(volume.id)) fail(errors, `${path}.id`, "must be a unique short slug"); else volumeIds.add(volume.id);
    if (typeof volume.container !== "string" || !containerPathPattern.test(volume.container)) fail(errors, `${path}.container`, "must be an absolute container path");
    const managed = volume.path !== undefined; const external = volume.hostPath !== undefined;
    if (managed === external) fail(errors, path, "must set exactly one of path (managed, under the app directory) or hostPath (external)");
    if (managed && (typeof volume.path !== "string" || !relativePathPattern.test(volume.path))) fail(errors, `${path}.path`, "must be a simple relative directory name");
    if (external && (typeof volume.hostPath !== "string" || !containerPathPattern.test(volume.hostPath))) fail(errors, `${path}.hostPath`, "must be an absolute host path");
    else if (external && !cleanHostPath(volume.hostPath)) fail(errors, `${path}.hostPath`, "must be a clean absolute path (no empty, . or .. segments)");
    for (const flag of ["readOnly", "backup", "configurable"]) if (volume[flag] !== undefined && typeof volume[flag] !== "boolean") fail(errors, `${path}.${flag}`, "must be boolean");
    if (volume.configurable && !external) fail(errors, `${path}.configurable`, "only external hostPath volumes can be configurable");
  });

  // env
  const env = Array.isArray(raw.env) ? raw.env : raw.env === undefined ? [] : (fail(errors, "manifest.env", "must be a list"), []);
  const envNames = new Set();
  env.forEach((entry, index) => {
    const path = `manifest.env[${index}]`;
    if (!isObject(entry)) return fail(errors, path, "must be a mapping");
    checkKeys(errors, path, entry, ["name", "label", "description", "type", "default", "required", "secret", "generate", "options", "optionsFrom", "fixed", "fromVpnProfile"], ["name"]);
    if (entry.optionsFrom !== undefined) {
      if (!envOptionSources.includes(entry.optionsFrom)) fail(errors, `${path}.optionsFrom`, `must be one of ${envOptionSources.join(", ")}`);
      if (entry.options !== undefined) fail(errors, `${path}.optionsFrom`, "give fixed options or optionsFrom, not both");
      if (entry.type !== undefined && entry.type !== "string") fail(errors, `${path}.optionsFrom`, "only string settings can take their choices from elsewhere");
    }
    if (entry.fromVpnProfile !== undefined && typeof entry.fromVpnProfile !== "boolean") fail(errors, `${path}.fromVpnProfile`, "must be boolean");
    if (typeof entry.name !== "string" || !envNamePattern.test(entry.name) || envNames.has(entry.name)) fail(errors, `${path}.name`, "must be a unique environment variable name"); else envNames.add(entry.name);
    if (entry.type !== undefined && !envTypes.includes(entry.type)) fail(errors, `${path}.type`, `must be one of ${envTypes.join(", ")}`);
    for (const flag of ["required", "secret", "generate", "fixed"]) if (entry[flag] !== undefined && typeof entry[flag] !== "boolean") fail(errors, `${path}.${flag}`, "must be boolean");
    if (entry.default !== undefined && !["string", "number", "boolean"].includes(typeof entry.default)) fail(errors, `${path}.default`, "must be a scalar");
    // options: the choices of a pick-one setting. Each is the value itself, or { value, label, hint }
    // where the value is a machine's word ("bind", "9.9.9.9;149.112.112.112") and a person needs
    // the label to choose. Only the value is ever stored, compared or written to the app's .env.
    if (entry.options !== undefined) {
      if (!Array.isArray(entry.options)) fail(errors, `${path}.options`, "must be a list of strings, or of { value, label, hint }");
      else {
        const seen = new Set();
        entry.options.forEach((option, optionIndex) => {
          const optionPath = `${path}.options[${optionIndex}]`;
          if (typeof option !== "string") {
            if (!isObject(option)) return fail(errors, optionPath, "must be a string or a mapping of value, label and hint");
            checkKeys(errors, optionPath, option, ["value", "label", "hint"], ["value", "label"]);
            if (typeof option.value !== "string") return fail(errors, `${optionPath}.value`, "must be a string");
            if (typeof option.label !== "string" || !option.label.trim() || option.label.length > 80) fail(errors, `${optionPath}.label`, "must be 1 to 80 characters of text");
            if (option.hint !== undefined && (typeof option.hint !== "string" || !option.hint.trim() || option.hint.length > 300)) fail(errors, `${optionPath}.hint`, "must be 1 to 300 characters of text");
          }
          const value = optionValue(option);
          if (seen.has(value)) fail(errors, optionPath, `repeats the value ${JSON.stringify(value)}`);
          seen.add(value);
        });
        if (entry.default !== undefined && ["string", "number", "boolean"].includes(typeof entry.default) && !seen.has(String(entry.default))) fail(errors, `${path}.default`, "must be one of the options");
      }
    }
    if (entry.generate && entry.type !== "password") fail(errors, `${path}.generate`, "only password entries can be generated");
    if (entry.fixed && entry.default === undefined) fail(errors, `${path}.fixed`, "fixed entries need a default");
  });

  // files: config files shipped with the app (a prometheus.yml, a datasource yaml), written into
  // the project directory and mounted read-only into the container. This is what lets a
  // multi-file app exist without app-specific JavaScript. A secret must never be baked into one,
  // so content that references a secret env var by ${NAME} is refused; non-secret settings and
  // ${PORT_<ID>} are interpolated at deploy time.
  const secretEnvNames = new Set(env.filter((entry) => entry?.secret || entry?.type === "password").map((entry) => entry.name));
  // Nor on a command line, the app's or a sidecar's (below): the image reads it from the environment.
  for (const name of secretsOnCommandLine(raw.command, secretEnvNames)) fail(errors, "manifest.command", `must not put the secret ${name} on the command line; pass it in the environment`);
  const files = Array.isArray(raw.files) ? raw.files : raw.files === undefined ? [] : (fail(errors, "manifest.files", "must be a list"), []);
  if (files.length > 16) fail(errors, "manifest.files", "at most 16 files");
  const filePaths = new Set();
  files.forEach((file, index) => {
    const path = `manifest.files[${index}]`;
    if (!isObject(file)) return fail(errors, path, "must be a mapping");
    checkKeys(errors, path, file, ["path", "container", "content", "readOnly"], ["path", "container", "content"]);
    // A safe relative path: no leading slash, no traversal, plain segments only.
    if (typeof file.path !== "string" || file.path.length > 200 || file.path.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(file.path) || !/^[A-Za-z0-9._/-]+$/.test(file.path)) fail(errors, `${path}.path`, "must be a safe relative path");
    else if (["compose.yaml", "compose.yaml.tmp", ".env", ".env.tmp"].includes(file.path)) fail(errors, `${path}.path`, "must not overwrite the generated compose or env file");
    else if (filePaths.has(file.path)) fail(errors, `${path}.path`, "duplicate file path"); else filePaths.add(file.path);
    if (typeof file.container !== "string" || !containerPathPattern.test(file.container)) fail(errors, `${path}.container`, "must be an absolute container path");
    if (typeof file.content !== "string" || file.content.length > 65536) fail(errors, `${path}.content`, "must be text of at most 64 KiB");
    else for (const match of file.content.matchAll(/\$\{([A-Z][A-Za-z0-9_]*)\}/g)) if (secretEnvNames.has(match[1])) fail(errors, `${path}.content`, `must not embed the secret ${match[1]}`);
    if (file.readOnly !== undefined && typeof file.readOnly !== "boolean") fail(errors, `${path}.readOnly`, "must be boolean");
  });

  // networkModes: the attachment options the owner may pick between (bridge/host). Absent means
  // the app is fixed to its own `network`. Host mode ignores published ports and skips sidecars,
  // so a manifest that needs its ports proxied through a sidecar (networkVia) cannot offer it.
  const baseNetwork = raw.network === "host" ? "host" : "bridge";
  let networkModes = [baseNetwork];
  if (raw.networkModes !== undefined) {
    if (!Array.isArray(raw.networkModes) || raw.networkModes.length === 0) fail(errors, "manifest.networkModes", "must be a non-empty list");
    else if (!raw.networkModes.every((mode) => networkModeChoices.includes(mode))) fail(errors, "manifest.networkModes", `entries must be one of ${networkModeChoices.join(", ")}`);
    else if (new Set(raw.networkModes).size !== raw.networkModes.length) fail(errors, "manifest.networkModes", "must not repeat a mode");
    else if (!raw.networkModes.includes(baseNetwork)) fail(errors, "manifest.networkModes", `must include the manifest's own network (${baseNetwork})`);
    else if (raw.networkModes.includes("host") && raw.networkVia !== undefined) fail(errors, "manifest.networkModes", "host mode cannot be offered together with networkVia");
    else networkModes = raw.networkModes;
  }

  // signIn: how to get into the app's own interface, so the card can show it in one place —
  // which page, which username, which password — and offer to change the password without a
  // hunt through Settings for the right variable.
  let signIn = null;
  if (raw.signIn !== undefined) {
    if (!isObject(raw.signIn)) fail(errors, "manifest.signIn", "must be a mapping");
    else {
      checkKeys(errors, "manifest.signIn", raw.signIn, ["path", "port", "username", "usernameEnv", "passwordEnv", "note"], ["passwordEnv"]);
      const passwordEntry = env.find((entry) => isObject(entry) && entry.name === raw.signIn.passwordEnv);
      if (!passwordEntry) fail(errors, "manifest.signIn.passwordEnv", "must name one of the app's env entries");
      else if (passwordEntry.type !== "password") fail(errors, "manifest.signIn.passwordEnv", "must name a password entry");
      if (raw.signIn.usernameEnv !== undefined && !env.some((entry) => isObject(entry) && entry.name === raw.signIn.usernameEnv)) fail(errors, "manifest.signIn.usernameEnv", "must name one of the app's env entries");
      if (raw.signIn.username !== undefined && raw.signIn.usernameEnv !== undefined) fail(errors, "manifest.signIn.username", "give a fixed username or a usernameEnv, not both");
      if (raw.signIn.username !== undefined && !(typeof raw.signIn.username === "string" && raw.signIn.username.length <= 128)) fail(errors, "manifest.signIn.username", "must be a short string");
      if (raw.signIn.path !== undefined && !(typeof raw.signIn.path === "string" && /^\/[^\s?#]*$/.test(raw.signIn.path))) fail(errors, "manifest.signIn.path", "must be an absolute path like /admin/");
      if (raw.signIn.port !== undefined && !ports.some((port) => isObject(port) && port.id === raw.signIn.port)) fail(errors, "manifest.signIn.port", "must name one of the app's ports");
      if (raw.signIn.note !== undefined && !(typeof raw.signIn.note === "string" && raw.signIn.note.length <= 600)) fail(errors, "manifest.signIn.note", "must be a string");
      signIn = { path: raw.signIn.path ?? null, port: raw.signIn.port ?? null, username: raw.signIn.username ?? null, usernameEnv: raw.signIn.usernameEnv ?? null, passwordEnv: raw.signIn.passwordEnv, note: raw.signIn.note ?? null };
    }
  }

  // health
  if (raw.health !== undefined) {
    if (!isObject(raw.health)) fail(errors, "manifest.health", "must be a mapping");
    else {
      checkKeys(errors, "manifest.health", raw.health, ["kind", "stableSeconds", "timeoutSeconds", "port", "path"]);
      if (raw.health.kind !== undefined && !healthKinds.includes(raw.health.kind)) fail(errors, "manifest.health.kind", `must be one of ${healthKinds.join(", ")}`);
      if (raw.health.kind === "http") {
        if (!ports.some((port) => isObject(port) && port.id === raw.health.port && (port.protocol ?? "tcp") === "tcp")) fail(errors, "manifest.health.port", "must name one of the app's TCP ports");
        if (raw.health.path !== undefined && !(typeof raw.health.path === "string" && raw.health.path.length <= 200 && /^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*$/.test(raw.health.path))) fail(errors, "manifest.health.path", "must be an absolute path like /health");
      } else if (raw.health.port !== undefined || raw.health.path !== undefined) fail(errors, "manifest.health.port", "port and path are for kind: http");
      for (const field of ["stableSeconds", "timeoutSeconds"]) if (raw.health[field] !== undefined && (!Number.isInteger(raw.health[field]) || raw.health[field] < 1 || raw.health[field] > 900)) fail(errors, `manifest.health.${field}`, "must be 1-900");
    }
  }

  // sidecars: unconfigurable helper services (a database, a broker) in the same compose project.
  // The main app reaches one at its sidecar id as hostname; sidecar env may reference ${VAR}
  // from the app's env (compose interpolates from the shared .env file).
  const sidecars = Array.isArray(raw.sidecars) ? raw.sidecars : raw.sidecars === undefined ? [] : (fail(errors, "manifest.sidecars", "must be a list"), []);
  const sidecarIds = new Set();
  const managedPaths = new Set(volumes.filter((volume) => isObject(volume) && typeof volume.path === "string").map((volume) => volume.path));
  sidecars.forEach((sidecar, index) => {
    const path = `manifest.sidecars[${index}]`;
    if (!isObject(sidecar)) return fail(errors, path, "must be a mapping");
    checkKeys(errors, path, sidecar, ["id", "image", "command", "env", "volumes", "capabilities", "devices", "gpu"], ["id", "image"]);
    if (sidecar.gpu !== undefined && sidecar.gpu !== "optional") fail(errors, `${path}.gpu`, "must be optional");
    if (sidecar.capabilities !== undefined && !(Array.isArray(sidecar.capabilities) && sidecar.capabilities.every((cap) => typeof cap === "string" && /^CAP_[A-Z_]+$/.test(cap)))) fail(errors, `${path}.capabilities`, "entries must look like CAP_NET_ADMIN");
    if (sidecar.devices !== undefined && !(Array.isArray(sidecar.devices) && sidecar.devices.every((device) => typeof device === "string" && /^\/dev\/[A-Za-z0-9._/-]+$/.test(device)))) fail(errors, `${path}.devices`, "entries must be /dev paths");
    if (typeof sidecar.id !== "string" || !keyPattern.test(sidecar.id) || sidecarIds.has(sidecar.id) || sidecar.id === raw.id) fail(errors, `${path}.id`, "must be a unique short slug distinct from the app id"); else sidecarIds.add(sidecar.id);
    if (typeof sidecar.image !== "string" || !imagePattern.test(sidecar.image)) fail(errors, `${path}.image`, "must be a valid image reference");
    if (sidecar.command !== undefined && !(Array.isArray(sidecar.command) && sidecar.command.every((part) => typeof part === "string"))) fail(errors, `${path}.command`, "must be an array of strings");
    for (const name of secretsOnCommandLine(sidecar.command, secretEnvNames)) fail(errors, `${path}.command`, `must not put the secret ${name} on the command line; pass it in the environment`);
    if (sidecar.env !== undefined && !(isObject(sidecar.env) && Object.entries(sidecar.env).every(([name, value]) => envNamePattern.test(name) && typeof value === "string" && value.length <= 512))) fail(errors, `${path}.env`, "must map variable names to strings");
    const sidecarVolumes = Array.isArray(sidecar.volumes) ? sidecar.volumes : sidecar.volumes === undefined ? [] : (fail(errors, `${path}.volumes`, "must be a list"), []);
    sidecarVolumes.forEach((volume, volumeIndex) => {
      const volumePath = `${path}.volumes[${volumeIndex}]`;
      if (!isObject(volume)) return fail(errors, volumePath, "must be a mapping");
      checkKeys(errors, volumePath, volume, ["id", "container", "path", "hostPath", "readOnly", "backup"], ["id", "container"]);
      if (typeof volume.id !== "string" || !keyPattern.test(volume.id)) fail(errors, `${volumePath}.id`, "must be a short slug");
      if (typeof volume.container !== "string" || !containerPathPattern.test(volume.container)) fail(errors, `${volumePath}.container`, "must be an absolute container path");
      // A sidecar mount is either managed project data (a relative path) or a read-only host
      // bind (an absolute hostPath, curated release content, for exporters that must read the
      // host). A host bind is always read-only: a monitoring sidecar never writes the host.
      if (volume.hostPath !== undefined) {
        if (volume.path !== undefined) fail(errors, volumePath, "set either path or hostPath, not both");
        if (typeof volume.hostPath !== "string" || !containerPathPattern.test(volume.hostPath)) fail(errors, `${volumePath}.hostPath`, "must be an absolute host path");
        else if (!cleanHostPath(volume.hostPath)) fail(errors, `${volumePath}.hostPath`, "must be a clean absolute path (no empty, . or .. segments)");
        if (volume.readOnly === false) fail(errors, `${volumePath}.readOnly`, "a sidecar host mount is always read-only");
      } else if (typeof volume.path !== "string" || !relativePathPattern.test(volume.path) || managedPaths.has(volume.path)) {
        fail(errors, `${volumePath}.path`, "must be a unique relative directory name (sidecar data is always managed)");
      } else managedPaths.add(volume.path);
      if (volume.backup !== undefined && typeof volume.backup !== "boolean") fail(errors, `${volumePath}.backup`, "must be boolean");
    });
  });
  if (sidecars.length && raw.network === "host") fail(errors, "manifest.sidecars", "host-network apps cannot have sidecars (no compose network to reach them on)");
  // modelRunner: this app runs language models, and BoxPilot can manage them for it — list what is
  // downloaded, pull another, remove one. `service` names the compose service holding the runner,
  // which is the app itself for a standalone engine and a sidecar for a bundle.
  let modelRunner = null;
  if (raw.modelRunner !== undefined) {
    if (!isObject(raw.modelRunner)) fail(errors, "manifest.modelRunner", "must be a mapping");
    else {
      checkKeys(errors, "manifest.modelRunner", raw.modelRunner, ["kind", "service"], ["kind", "service"]);
      if (raw.modelRunner.kind !== "ollama") fail(errors, "manifest.modelRunner.kind", "must be ollama");
      const known = raw.modelRunner.service === raw.id || sidecars.some((sidecar) => isObject(sidecar) && sidecar.id === raw.modelRunner.service);
      if (!known) fail(errors, "manifest.modelRunner.service", "must be this app or one of its sidecars");
      if (!errors.some((error) => error.startsWith("manifest.modelRunner"))) modelRunner = { kind: raw.modelRunner.kind, service: raw.modelRunner.service };
    }
  }

  // networkVia: the app shares a sidecar's network namespace (a VPN container) and its ports are published there.
  if (raw.networkVia !== undefined) {
    if (typeof raw.networkVia !== "string" || !sidecarIds.has(raw.networkVia)) fail(errors, "manifest.networkVia", "must name one of the sidecars");
    if (raw.network === "host") fail(errors, "manifest.networkVia", "cannot be combined with host networking");
  }

  // setup: optional post-install choices (blocklists, plugins) run inside the running container
  // with `docker compose exec`. Commands must be idempotent: they run again on every settings change.
  const argv = (value) => Array.isArray(value) && value.length > 0 && value.length <= 32 && value.every((part) => typeof part === "string" && part.length <= 2048 && !/[\0]/.test(part));
  if (raw.setup !== undefined) {
    if (!isObject(raw.setup)) fail(errors, "manifest.setup", "must be a mapping");
    else {
      checkKeys(errors, "manifest.setup", raw.setup, ["title", "note", "finalize", "finalizeLabel", "choices"], ["title", "choices"]);
      if (typeof raw.setup.title !== "string" || !raw.setup.title.trim() || raw.setup.title.length > 80) fail(errors, "manifest.setup.title", "must be a short string");
      if (raw.setup.note !== undefined && typeof raw.setup.note !== "string") fail(errors, "manifest.setup.note", "must be a string");
      if (raw.setup.finalize !== undefined && !argv(raw.setup.finalize)) fail(errors, "manifest.setup.finalize", "must be a non-empty argv list");
      if (raw.setup.finalizeLabel !== undefined && typeof raw.setup.finalizeLabel !== "string") fail(errors, "manifest.setup.finalizeLabel", "must be a string");
      const choices = Array.isArray(raw.setup.choices) ? raw.setup.choices : (fail(errors, "manifest.setup.choices", "must be a list"), []);
      if (choices.length > 24) fail(errors, "manifest.setup.choices", "may list at most 24 choices");
      const choiceIds = new Set();
      choices.forEach((choice, index) => {
        const path = `manifest.setup.choices[${index}]`;
        if (!isObject(choice)) return fail(errors, path, "must be a mapping");
        checkKeys(errors, path, choice, ["id", "label", "description", "website", "recommended", "exec", "service"], ["id", "label", "exec"]);
        if (choice.service !== undefined && !(typeof choice.service === "string" && sidecarIds.has(choice.service))) fail(errors, `${path}.service`, "must name one of the sidecars");
        if (typeof choice.id !== "string" || !keyPattern.test(choice.id) || choiceIds.has(choice.id)) fail(errors, `${path}.id`, "must be a unique short slug"); else choiceIds.add(choice.id);
        if (typeof choice.label !== "string" || !choice.label.trim() || choice.label.length > 80) fail(errors, `${path}.label`, "must be a short string");
        if (choice.description !== undefined && typeof choice.description !== "string") fail(errors, `${path}.description`, "must be a string");
        if (choice.website !== undefined && !(typeof choice.website === "string" && /^https:\/\/[^\s]+$/.test(choice.website))) fail(errors, `${path}.website`, "must be an https URL");
        if (choice.recommended !== undefined && typeof choice.recommended !== "boolean") fail(errors, `${path}.recommended`, "must be boolean");
        if (!argv(choice.exec)) fail(errors, `${path}.exec`, "must be a non-empty argv list");
      });
    }
  }

  for (const listField of ["capabilities", "devices", "extraHosts"]) {
    if (raw[listField] !== undefined && !(Array.isArray(raw[listField]) && raw[listField].every((item) => typeof item === "string" && item.length <= 128 && !/\s/.test(item)))) fail(errors, `manifest.${listField}`, "must be a list of tokens");
  }
  if (Array.isArray(raw.capabilities) && raw.capabilities.some((cap) => !/^CAP_[A-Z_]+$/.test(cap))) fail(errors, "manifest.capabilities", "entries must look like CAP_NET_ADMIN");
  // Anything with host-level reach (Docker socket, host network, kernel-level capabilities) at least asks for a confirmation.
  if (systemReach(raw).length && raw.risk === "low") fail(errors, "manifest.risk", "must be medium or high: this app reaches the Docker socket, the host network, or kernel capabilities");
  if (raw.sysctls !== undefined && !(Array.isArray(raw.sysctls) && raw.sysctls.length <= 16 && raw.sysctls.every((entry) => typeof entry === "string" && /^net\.[a-z0-9_.]+=[A-Za-z0-9_.-]+$/.test(entry)))) fail(errors, "manifest.sysctls", "entries must be net.* kernel settings like net.ipv4.ip_forward=1");
  if (Array.isArray(raw.devices) && raw.devices.some((device) => !/^\/dev\/[A-Za-z0-9._/?*[\]-]+$/.test(device))) fail(errors, "manifest.devices", "entries must be /dev paths (globs like /dev/sd? are resolved at install time)");
  // `devices` is what the app is for — a Zigbee stick, a printer — and the install refuses without
  // one. `optionalDevices` only makes it faster: a GPU render node for transcoding. Passed through
  // when the server has one, left out when it does not, and never a reason not to install.
  if (raw.optionalDevices !== undefined && !(Array.isArray(raw.optionalDevices) && raw.optionalDevices.every((device) => typeof device === "string" && /^\/dev\/[A-Za-z0-9._/?*[\]-]+$/.test(device)))) fail(errors, "manifest.optionalDevices", "entries must be /dev paths (globs like /dev/dri/renderD* are resolved at install time)");

  if (errors.length) return { manifest: null, errors };

  const manifest = Object.freeze({
    schemaVersion: 2,
    id: raw.id,
    name: raw.name.trim(),
    category: raw.category.trim(),
    description: raw.description.trim(),
    website: raw.website ?? null,
    icon: raw.icon ?? null,
    risk: raw.risk ?? "medium",
    notes: raw.notes ?? null,
    publicHostname: raw.publicHostname ? { env: raw.publicHostname.env } : null,
    defaultExposure: raw.defaultExposure ?? "lan",
    actions: (Array.isArray(raw.actions) ? raw.actions : []).map((action) => ({ id: action.id, label: action.label.trim(), description: action.description ?? null, operation: action.operation })),
    connections: (Array.isArray(raw.connections) ? raw.connections : []).map((connection) => ({ app: connection.app, role: connection.role, where: connection.where, note: connection.note ?? null })),
    image: { reference: raw.image.reference, version: raw.image.version ?? null, digestPinned: raw.image.reference.includes("@sha256:"), formerRepositories: raw.image.formerRepositories ?? [], releaseNotes: typeof raw.image.releaseNotes === "string" ? raw.image.releaseNotes.replaceAll("{version}", raw.image.version ?? "") : null },
    // A TCP port is assumed to be the app's web interface unless the manifest says otherwise; a
    // UDP one never can be, so it keeps its LAN binding rather than vanishing.
    ports: ports.map((port) => ({ id: port.id, label: port.label ?? port.id, container: port.container, host: port.host ?? port.container, protocol: port.protocol ?? "tcp", exposure: port.exposure ?? "lan", fixed: port.fixed ?? false, tailnet: port.tailnet ?? ((port.protocol ?? "tcp") === "udp" ? "unchanged" : "serve"), containerFollowsHost: port.containerFollowsHost ?? false })),
    volumes: volumes.map((volume) => ({ id: volume.id, label: volume.label ?? volume.id, container: volume.container, path: volume.path ?? null, hostPath: volume.hostPath ?? null, readOnly: volume.readOnly ?? false, backup: volume.backup ?? (volume.path !== undefined), configurable: volume.configurable ?? false, description: volume.description ?? null, subdirectories: volume.subdirectories ?? [] })),
    files: files.map((file) => ({ path: file.path, container: file.container, content: file.content, readOnly: file.readOnly ?? true })),
    env: env.map((entry) => ({ name: entry.name, label: entry.label ?? entry.name, description: entry.description ?? null, type: entry.type ?? "string", default: entry.default ?? null, required: entry.required ?? false, secret: entry.type === "password" || entry.secret === true, generate: entry.generate ?? false, options: entry.options ? entry.options.map(optionValue) : null, optionLabels: optionLabelsOf(entry.options), optionsFrom: entry.optionsFrom ?? null, fixed: entry.fixed ?? false, fromVpnProfile: entry.fromVpnProfile ?? false })),
    health: { kind: raw.health?.kind ?? "running", stableSeconds: raw.health?.stableSeconds ?? 10, timeoutSeconds: raw.health?.timeoutSeconds ?? 180, ...(raw.health?.kind === "http" ? { port: raw.health.port, path: raw.health.path ?? "/" } : {}) },
    capabilities: raw.capabilities ?? [],
    devices: raw.devices ?? [],
    optionalDevices: raw.optionalDevices ?? [],
    signIn,
    extraHosts: raw.extraHosts ?? [],
    command: raw.command ?? null,
    user: raw.user ?? null,
    network: raw.network ?? "bridge",
    uninstall: { note: raw.uninstall?.note ?? null },
    setup: raw.setup ? {
      title: raw.setup.title.trim(),
      note: raw.setup.note ?? null,
      finalize: raw.setup.finalize ?? null,
      finalizeLabel: raw.setup.finalizeLabel ?? null,
      choices: raw.setup.choices.map((choice) => ({ id: choice.id, label: choice.label.trim(), description: choice.description ?? null, website: choice.website ?? null, recommended: choice.recommended ?? false, exec: [...choice.exec], service: choice.service ?? null })),
    } : null,
    networkVia: raw.networkVia ?? null,
    usesVpnProfile: raw.usesVpnProfile ?? false,
    networkModes,
    modelRunner,
    sysctls: raw.sysctls ?? [],
    shmSize: raw.shmSize ?? null,
    stopGracePeriod: raw.stopGracePeriod ?? null,
    gpu: raw.gpu ?? null,
    sidecars: sidecars.map((sidecar) => ({
      id: sidecar.id,
      image: sidecar.image,
      command: sidecar.command ?? null,
      env: sidecar.env ?? {},
      capabilities: sidecar.capabilities ?? [],
      devices: sidecar.devices ?? [],
      gpu: sidecar.gpu ?? null,
      volumes: (sidecar.volumes ?? []).map((volume) => ({ id: volume.id, container: volume.container, path: volume.path ?? null, hostPath: volume.hostPath ?? null, readOnly: volume.readOnly ?? Boolean(volume.hostPath), backup: volume.hostPath ? false : (volume.backup ?? true) })),
    })),
  });
  return { manifest, errors: [] };
}

const strongCapabilities = Object.freeze(["CAP_SYS_ADMIN", "CAP_SYS_MODULE", "CAP_SYS_RAWIO", "CAP_SYS_PTRACE", "CAP_NET_ADMIN", "CAP_DAC_READ_SEARCH", "CAP_BPF", "CAP_PERFMON", "CAP_SYS_BOOT"]);
// hostReachOf reads raw manifests too, so every path is normalised before a prefix test.
const normalizedHostPath = (hostPath) => posix.normalize(hostPath).replace(/\/+$/, "") || "/";
// A read-only bind of /run, /var/run or anything holding them still lets the container connect()
// to docker.sock inside: a read-only mount does not stop a socket being used (M94).
const dockerSocket = (hostPath) => {
  if (typeof hostPath !== "string") return false;
  const normalized = normalizedHostPath(hostPath);
  return /docker\.sock$/.test(normalized) || ["/run", "/var/run"].some((holder) => holder === normalized || holder.startsWith(normalized === "/" ? "/" : `${normalized}/`));
};

/**
 * What in one container (the app, or a sidecar) gives it the server rather than a box of its own:
 * Docker's socket, the host's network, a kernel-level capability. Read from a raw manifest as well
 * as a validated one, so it takes nothing on trust about the shape.
 *
 * @param {any} container
 * @returns {string[]}
 */
function systemReach(container) {
  const reach = [];
  if (Array.isArray(container?.volumes) && container.volumes.some((volume) => dockerSocket(volume?.hostPath))) reach.push("Docker's socket");
  if (container?.network === "host") reach.push("the host's network");
  const capabilities = Array.isArray(container?.capabilities) ? container.capabilities.filter((cap) => strongCapabilities.includes(cap)) : [];
  if (capabilities.length) reach.push(capabilities.join(", "));
  return reach;
}

/**
 * Where an app's data folders are expected to live. A folder outside these, mounted read-write into
 * a container that often runs as root inside, can be /var/spool/cron or an admin's home: a crontab
 * or ~/.ssh, which is root on this server (escalation.mjs raises choosing one to the owner).
 */
export const dataRoots = Object.freeze(["/mnt", "/media", "/srv"]);
const insideDataRoots = (folder) => dataRoots.some((root) => folder.replace(/\/+$/, "").startsWith(`${root}/`));
// /home itself, a folder inside it, or a folder that holds it (/ does).
const readsHomes = (folder) => { const trimmed = folder.replace(/\/+$/, "") || "/"; return trimmed === "/" || trimmed === "/home" || trimmed.startsWith("/home/"); };

/**
 * The read-only host binds among these volumes that read what is the server's: a protected location,
 * the backups, or the homes. A sidecar's host binds are read-only whether or not they say so.
 *
 * @param {any} volumes
 * @param {{ readOnlyUnlessSaid?: boolean }} [options]
 * @returns {string[]}
 */
function readsOfServer(volumes, { readOnlyUnlessSaid = false } = {}) {
  return (Array.isArray(volumes) ? volumes : [])
    .filter((volume) => typeof volume?.hostPath === "string" && (readOnlyUnlessSaid ? volume.readOnly !== false : Boolean(volume.readOnly)) && !/docker\.sock$/.test(volume.hostPath))
    .map((volume) => normalizedHostPath(volume.hostPath))
    .filter((folder) => isDeniedHostPath(folder) || isBackupDestinationPath(folder) || readsHomes(folder));
}

/**
 * Everything in a validated manifest that reaches the server itself, sidecars included, in words
 * for a refusal: Docker's socket, the host's network (or offering it as a choice), a kernel-level
 * capability, or a host folder it may write that is outside the data roots, a protected location,
 * or where the backups are kept. Empty when the app stays in its own box.
 *
 * M72 (ADR-019): a private manifest with any of these is root on the server for whoever installs
 * it, so it must say risk: high (catalog/index.mjs, privateManifestProblems). Built-in manifests are
 * held only to "not low" for the first three, above.
 *
 * @param {any} manifest
 * @returns {string[]}
 */
export function hostReachOf(manifest) {
  const reach = systemReach(manifest);
  if (manifest?.network !== "host" && Array.isArray(manifest?.networkModes) && manifest.networkModes.includes("host")) reach.push("the host's network, offered as a choice");
  const writable = (Array.isArray(manifest?.volumes) ? manifest.volumes : [])
    .filter((volume) => typeof volume?.hostPath === "string" && !volume.readOnly && !/docker\.sock$/.test(volume.hostPath))
    .map((volume) => normalizedHostPath(volume.hostPath))
    .filter((folder) => isDeniedHostPath(folder) || !insideDataRoots(folder) || isBackupDestinationPath(folder));
  if (writable.length) reach.push(`writes ${writable.join(", ")}`);
  // Reading is reaching too where what it reads is the server's: /etc/shadow, root's or a person's
  // SSH keys, every app's .env and the controller database in the backups (review of M72).
  const read = readsOfServer(manifest?.volumes);
  if (read.length) reach.push(`reads ${read.join(", ")}`);
  // A device is the hardware itself: a raw disk is every file on it, whatever the mounts say.
  const devices = [...(manifest?.devices ?? []), ...(manifest?.optionalDevices ?? [])];
  if (devices.length) reach.push(`devices ${devices.join(", ")}`);
  // A sidecar's host mounts are always read-only, but read-only is not harmless: /run is Docker's
  // socket and /etc is the password hashes, so they count by the same read rule as the app's (M94).
  for (const sidecar of Array.isArray(manifest?.sidecars) ? manifest.sidecars : []) {
    const sidecarReach = systemReach(sidecar);
    const sidecarRead = readsOfServer(sidecar?.volumes, { readOnlyUnlessSaid: true });
    if (sidecarRead.length) sidecarReach.push(`reads ${sidecarRead.join(", ")}`);
    if (Array.isArray(sidecar?.devices) && sidecar.devices.length) sidecarReach.push(`devices ${sidecar.devices.join(", ")}`);
    if (sidecarReach.length) reach.push(`sidecar ${sidecar.id}: ${sidecarReach.join(", ")}`);
  }
  return reach;
}

// Each is a place a container writing as root turns into root on the server: cron's spool, dpkg's
// maintainer scripts, cloud-init's per-boot scripts, polkit's rules, containerd's own state.
// Also denied below, for what reading them gives (M94): LXD's and Incus's root-equivalent sockets
// under /var/snap and /var/lib, and /var/backups, which holds shadow.bak.
export const rootReachableLocations = Object.freeze(["/var/lib/containerd", "/var/spool", "/var/lib/dpkg", "/var/lib/cloud", "/var/lib/polkit-1"]);
const hostPathDenyPrefixes = ["/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/run", "/var/run", "/var/lib/boxpilot", "/var/lib/boxpilot-managed", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/var/lib/docker", "/var/lib/libvirt", "/opt/boxpilot", "/snap", "/var/lib/snapd", "/var/snap", "/var/lib/lxd", "/var/lib/incus", "/var/backups", ...rootReachableLocations];

/**
 * True when a (resolved) host path is one the deployer must never bind-mount: a protected location,
 * something inside one, or a folder that holds one - /var hands the app /var/lib/boxpilot with it.
 */
export function isDeniedHostPath(candidate) {
  const normalized = String(candidate ?? "").replace(/\/+$/, "") || "/";
  return normalized === "/" || hostPathDenyPrefixes.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`) || prefix.startsWith(`${normalized}/`));
}

/**
 * Validate user-supplied install values against a manifest. Returns `{ values, errors }` with
 * every port/env/volume filled in from defaults. `values` shape: `{ ports: {id: n}, env: {NAME: v}, volumes: {id: path} }`.
 */
export function resolveValues(manifest, raw = {}) {
  const errors = [];
  if (!isObject(raw)) return { values: null, errors: ["values must be an object"] };
  checkKeys(errors, "values", raw, ["ports", "env", "volumes", "setup", "exposure", "networkMode"]);
  const ports = {}; const env = {}; const volumes = {};
  const rawPorts = isObject(raw.ports) ? raw.ports : raw.ports === undefined ? {} : (fail(errors, "values.ports", "must be an object"), {});
  for (const key of Object.keys(rawPorts)) if (!manifest.ports.some((port) => port.id === key)) fail(errors, `values.ports.${key}`, "is not a port of this application");
  for (const port of manifest.ports) {
    const provided = rawPorts[port.id];
    if (provided === undefined) { ports[port.id] = port.host; continue; }
    if (port.fixed && provided !== port.host) { fail(errors, `values.ports.${port.id}`, "is fixed for this application"); continue; }
    if (!Number.isInteger(provided) || provided < 1 || provided > 65535) { fail(errors, `values.ports.${port.id}`, "must be a port number"); continue; }
    ports[port.id] = provided;
  }
  const seen = new Map();
  for (const port of manifest.ports) { const key = `${ports[port.id]}/${port.protocol}`; if (seen.has(key) && seen.get(key) !== port.id) fail(errors, `values.ports.${port.id}`, `collides with ${seen.get(key)}`); seen.set(key, port.id); }

  const rawEnv = isObject(raw.env) ? raw.env : raw.env === undefined ? {} : (fail(errors, "values.env", "must be an object"), {});
  for (const key of Object.keys(rawEnv)) if (!manifest.env.some((entry) => entry.name === key)) fail(errors, `values.env.${key}`, "is not a setting of this application");
  for (const entry of manifest.env) {
    let value = rawEnv[entry.name];
    if (entry.fixed) { env[entry.name] = String(entry.default); continue; }
    if (value === undefined || value === "" || value === null) {
      if (entry.generate) { env[entry.name] = ""; continue; } // filled by the deployer with a random secret
      if (entry.default !== null && entry.default !== undefined) { env[entry.name] = String(entry.default); continue; }
      if (entry.required) fail(errors, `values.env.${entry.name}`, "is required");
      continue;
    }
    if (typeof value === "boolean") value = value ? "true" : "false";
    if (typeof value === "number") value = String(value);
    if (typeof value !== "string") { fail(errors, `values.env.${entry.name}`, "must be a string"); continue; }
    if (value.length > 512 || /[\0\r\n]/.test(value)) { fail(errors, `values.env.${entry.name}`, "is too long or contains line breaks"); continue; }
    if (entry.type === "number" && !/^-?\d+(\.\d+)?$/.test(value)) { fail(errors, `values.env.${entry.name}`, "must be a number"); continue; }
    if (entry.type === "boolean" && !["true", "false"].includes(value)) { fail(errors, `values.env.${entry.name}`, "must be true or false"); continue; }
    if (entry.type === "timezone" && !isKnownTimeZone(value)) { fail(errors, `values.env.${entry.name}`, "must be a time zone this server knows, in Region/City form"); continue; }
    if (entry.type === "path" && !/^\/[^\0]*$/.test(value)) { fail(errors, `values.env.${entry.name}`, "must be an absolute path"); continue; }
    if (entry.options && !entry.options.includes(value)) { fail(errors, `values.env.${entry.name}`, `must be one of ${entry.options.join(", ")}`); continue; }
    // A secret is stored single-quoted in the app's .env, where a closing backslash would escape
    // the quote that ends the value. Every other character survives that form intact.
    if (entry.secret && value.endsWith("\\")) { fail(errors, `values.env.${entry.name}`, "cannot end with a backslash"); continue; }
    env[entry.name] = value;
  }

  const rawVolumes = isObject(raw.volumes) ? raw.volumes : raw.volumes === undefined ? {} : (fail(errors, "values.volumes", "must be an object"), {});
  for (const key of Object.keys(rawVolumes)) if (!manifest.volumes.some((volume) => volume.id === key && volume.configurable)) fail(errors, `values.volumes.${key}`, "is not a configurable volume of this application");
  for (const volume of manifest.volumes) {
    if (!volume.hostPath) continue;
    const provided = rawVolumes[volume.id];
    if (provided === undefined) { volumes[volume.id] = volume.hostPath; continue; }
    if (typeof provided !== "string" || !/^\/[^\0]*$/.test(provided) || provided.includes("/../") || provided.endsWith("/..") || provided.length > 512) { fail(errors, `values.volumes.${volume.id}`, "must be a clean absolute path"); continue; }
    // The compose file mounts it as "host:container[:ro]", which a colon in the folder name splits.
    if (provided.includes(":")) { fail(errors, `values.volumes.${volume.id}`, "cannot contain \":\"; Docker reads it as the end of the folder name. Rename the folder or pick another"); continue; }
    const normalized = provided.replace(/\/+$/, "") || "/";
    // "/./etc", "//etc", "/etc/." would pass a prefix test and still reach the real directory.
    if (normalized.split("/").some((segment, index) => index > 0 && (segment === "" || segment === "." || segment === ".."))) { fail(errors, `values.volumes.${volume.id}`, "must be a clean absolute path (no empty, . or .. segments)"); continue; }
    if (isDeniedHostPath(normalized)) { fail(errors, `values.volumes.${volume.id}`, "points at a protected system location"); continue; }
    volumes[volume.id] = normalized;
  }
  // setup choices: unknown ids are errors; omitted on install means "the recommended ones".
  let setup;
  if (manifest.setup) {
    if (raw.setup === undefined) setup = manifest.setup.choices.filter((choice) => choice.recommended).map((choice) => choice.id);
    else if (!Array.isArray(raw.setup) || raw.setup.some((id) => typeof id !== "string")) fail(errors, "values.setup", "must be a list of choice ids");
    else {
      setup = [...new Set(raw.setup)];
      for (const id of setup) if (!manifest.setup.choices.some((choice) => choice.id === id)) fail(errors, `values.setup.${id}`, "is not a setup choice of this application");
    }
  } else if (raw.setup !== undefined && !(Array.isArray(raw.setup) && raw.setup.length === 0)) {
    fail(errors, "values.setup", "this application has no setup choices");
  }
  let exposure;
  if (raw.exposure !== undefined && raw.exposure !== null) {
    if (!appExposures.includes(raw.exposure)) fail(errors, "values.exposure", `must be one of ${appExposures.join(", ")}`);
    else exposure = raw.exposure;
  }
  let networkMode;
  if (raw.networkMode !== undefined && raw.networkMode !== null) {
    if (!manifest.networkModes.includes(raw.networkMode)) fail(errors, "values.networkMode", `must be one of ${manifest.networkModes.join(", ")}`);
    else networkMode = raw.networkMode;
  }

  if (errors.length) return { values: null, errors };
  return { values: { ports, env, volumes, ...(exposure ? { exposure } : {}), ...(networkMode ? { networkMode } : {}), ...(manifest.setup ? { setup } : {}) }, errors: [] };
}

/**
 * Drop stored value keys the current manifest no longer accepts, so update/redeploy of an
 * installed app never fails on settings the operator could not change anyway (for example a
 * non-configurable volume echoed into old state, or a setting a manifest revision removed).
 * A fixed port is one of those: every port is stored, so a revision that moves a fixed port (or
 * fixes one the owner had moved) would otherwise be refused as "is fixed for this application"
 * on every update, rollback and reinstall. The stored number is dropped and the manifest's is used.
 */
export function sanitizeStoredValues(manifest, stored = {}) {
  const raw = isObject(stored) ? stored : {};
  const ports = isObject(raw.ports) ? raw.ports : {};
  const env = isObject(raw.env) ? raw.env : {};
  const volumes = isObject(raw.volumes) ? raw.volumes : {};
  return {
    ports: Object.fromEntries(Object.entries(ports).filter(([id]) => manifest.ports.some((port) => port.id === id && !port.fixed))),
    env: Object.fromEntries(Object.entries(env).filter(([name]) => manifest.env.some((entry) => entry.name === name))),
    volumes: Object.fromEntries(Object.entries(volumes).filter(([id]) => manifest.volumes.some((volume) => volume.id === id && volume.configurable))),
    ...(appExposures.includes(raw.exposure) ? { exposure: raw.exposure } : {}),
    ...(manifest.networkModes.includes(raw.networkMode) ? { networkMode: raw.networkMode } : {}),
    ...(manifest.setup && Array.isArray(raw.setup) ? { setup: raw.setup.filter((id) => manifest.setup.choices.some((choice) => choice.id === id)) } : {}),
  };
}
