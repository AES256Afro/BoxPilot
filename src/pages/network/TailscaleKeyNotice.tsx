import type { ReactNode } from "react";
import { relativeTime } from "../../home/format";
import { CodeBlock, Notice, type Status } from "../../ui";
import { LinkButton } from "./parts";
import type { TailnetKey } from "./types";

/*
 * The server's Tailscale key on the Tailnet tab: when it expires, and how to sign the server in again
 * once it has. The days match the alert's (server/tailscale-key.mjs).
 */

const machinesUrl = "https://login.tailscale.com/admin/machines";
const dayMs = 24 * 60 * 60 * 1000;

const day = (iso: string) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "long", year: "numeric" });

/** Whether the server has to sign in again: Tailscale says so, or the key's date has passed. */
export const signInNeeded = (key: TailnetKey | null | undefined, now: number): boolean =>
  Boolean(key?.known && (key.signInNeeded || (key.expiresAt && Date.parse(key.expiresAt) <= now)));

/** The key's date for the tab's facts; null when Tailscale has not said. */
export function keyFact(key: TailnetKey | null | undefined, now: number): { value: string; hint?: string; status?: Status } | null {
  if (!key?.known) return null;
  if (!key.expiresAt) return { value: "Never" };
  const left = Date.parse(key.expiresAt) - now;
  return { value: day(key.expiresAt), hint: relativeTime(key.expiresAt, now) ?? undefined, status: left <= 3 * dayMs ? "danger" : left <= 14 * dayMs ? "warning" : undefined };
}

const machinesLink = <LinkButton href={machinesUrl} external>Open Machines in the Tailscale admin console</LinkButton>;

/** Before the date, how to keep the server connected. Nothing until two weeks are left. */
export function KeyExpiring({ tailnetKey, now }: { tailnetKey: TailnetKey | null | undefined; now: number }) {
  const fact = keyFact(tailnetKey, now);
  if (!fact?.status || signInNeeded(tailnetKey, now)) return null;
  return (
    <Notice tone={fact.status === "danger" ? "danger" : "warning"} title={`This server's Tailscale key expires on ${fact.value}`} action={machinesLink}>
      <p>After that nothing reaches this server over Tailscale until it signs in again. To keep it connected, open the admin console, find this server and choose Disable key expiry in its menu.</p>
      <p>To renew the key for another term instead, run <code>sudo tailscale up --force-reauth</code> on the server and open the link it prints. Do that at its keyboard or over SSH on your own network: Tailscale can disconnect while you sign in.</p>
    </Notice>
  );
}

/** Once the key has expired: Tailscale's sign-in link, or how to get one. */
export function SignInAgain({ tailnetKey, loginUrl, canSignIn }: { tailnetKey: TailnetKey; loginUrl: string | null; canSignIn: boolean }) {
  let action: ReactNode = machinesLink;
  if (!canSignIn) action = undefined;
  else if (loginUrl) action = <LinkButton href={loginUrl} external variant="primary">Sign in at {new URL(loginUrl).host}</LinkButton>;
  return (
    <Notice tone="danger" title="Tailscale needs this server to sign in again" action={action}>
      <p>{tailnetKey.expiresAt ? `Its Tailscale key expired on ${day(tailnetKey.expiresAt)}` : "Its Tailscale key expired, or it was removed from the tailnet"}, so nothing reaches it over Tailscale.</p>
      {!canSignIn ? <p>An operator or the owner can sign it in from this page.</p>
        : loginUrl ? <p>Sign in with the account this server's tailnet belongs to: the server joins the tailnet you sign in to. Then choose Check again.</p>
          : (
            <>
              <p>Run this on the server, at its keyboard or over SSH on your own network, and open the link it prints. If it answers with a longer command, run that one: it keeps the settings this server has now.</p>
              <CodeBlock label="Sign in to Tailscale again">sudo tailscale up --force-reauth</CodeBlock>
              <p>Without a way to reach the server, open the admin console and choose Temporarily extend key in this server's menu. It reconnects for 30 minutes: choose Disable key expiry before they are over.</p>
            </>
          )}
    </Notice>
  );
}
