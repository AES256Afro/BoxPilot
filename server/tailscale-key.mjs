/**
 * When this server's Tailscale key runs out, and whether Tailscale is waiting for a new sign-in.
 *
 * A device's key lasts up to 180 days unless its owner turned expiry off. When it runs out the server
 * leaves the tailnet, and with it every way in that uses Tailscale: BoxPilot over Serve, the
 * tailnet-only apps, SSH. `tailscale status --json` says when (Self.KeyExpiry) and, once a sign-in has
 * been asked for, where (AuthURL); BoxPilot read neither, so remote access ended with no notice.
 */

const dayMs = 24 * 60 * 60 * 1000;
/** Said once at two weeks, and again, as urgent, at three days. */
const soonDays = 14;
const urgentDays = 3;

/** States in which Tailscale knows its own answer; NoState and Starting pass by themselves. */
const settledStates = new Set(["Running", "Stopped", "NeedsLogin", "NeedsMachineAuth"]);

const parse = (stdout) => { try { return JSON.parse(stdout); } catch { return null; } };

/**
 * The key, from `tailscale status --json`. `known` is false while Tailscale has no answer yet, which
 * is not the same as a key that never expires (`known` with no `expiresAt`).
 * `signInNeeded` leaves out a server that never joined and one signed out on purpose: neither has a
 * node key. After a restart with an expired key Tailscale reports no expiry, only the state.
 * @param {string} stdout
 * @returns {{ known: boolean, expiresAt: string | null, signInNeeded: boolean }}
 */
export function readTailscaleKey(stdout) {
  const status = parse(stdout);
  if (!settledStates.has(status?.BackendState)) return { known: false, expiresAt: null, signInNeeded: false };
  const at = typeof status.Self?.KeyExpiry === "string" ? Date.parse(status.Self.KeyExpiry) : Number.NaN;
  // Go writes a time that was never set as the year 1.
  const expiresAt = at > 0 ? new Date(at).toISOString() : null;
  const signInNeeded = status.BackendState === "NeedsLogin" && (status.HaveNodeKey === true || status.Self?.Expired === true || expiresAt !== null);
  return { known: true, expiresAt, signInNeeded };
}

/**
 * The link that signs this server in, or null. Whoever opens it chooses the tailnet the server joins,
 * so the route gives it to operators and the owner only. Any https host: a self-hosted control server
 * has its own.
 * @param {string} stdout
 * @returns {string | null}
 */
export function readTailscaleLoginUrl(stdout) {
  const status = parse(stdout);
  if (status?.BackendState !== "NeedsLogin" || typeof status.AuthURL !== "string") return null;
  try {
    const url = new URL(status.AuthURL);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * How far along an expiring key is: null (nothing to say), then 1, 2 and 3 for two weeks, three days
 * and signed out. A server whose Tailscale was turned off by hand has nothing to say either.
 * @param {{ known?: boolean, expiresAt?: string | null, signInNeeded?: boolean } | null | undefined} key
 * @param {{ connected: boolean, now: Date }} options
 * @returns {1 | 2 | 3 | null}
 */
export function tailscaleKeyStage(key, { connected, now }) {
  if (!key?.known) return null;
  if (key.signInNeeded) return 3;
  if (!connected || !key.expiresAt) return null;
  const left = Date.parse(key.expiresAt) - now.getTime();
  if (left <= 0) return 3;
  return left <= urgentDays * dayMs ? 2 : left <= soonDays * dayMs ? 1 : null;
}
