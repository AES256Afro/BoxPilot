import { useEffect, useSyncExternalStore } from "react";
import { agentsApi } from "../pages/agents/api";

/**
 * How many agent cards wait for this account (M108, audit QoL 5.4): the dock and the sidebar count
 * them on Agents, where a scheduled run's card used to wait unseen until it lapsed. Read by the shell
 * when someone signs in, and again by the agents glance (Today, Home, Ops) and the Agents page.
 */
let waiting = 0;
const listeners = new Set<() => void>();

export function publishCardsWaiting(count: number): void {
  const next = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  if (next === waiting) return;
  waiting = next;
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const count = () => waiting;

export function useCardsWaiting(): number {
  return useSyncExternalStore(subscribe, count, count);
}

/** Every few minutes at most: the tab coming back reads it again, a quick switch of tabs does not. */
const readGapMs = 300_000;

/**
 * The shell's own read, for the owner and operators: once on signing in, and when the tab is shown
 * again after `readGapMs`. Most looks' landing pages draw no agents glance, so without it the count
 * waited for a visit to Today, Ops or Agents.
 */
export function useReadCardsWaiting(role: string | null): void {
  useEffect(() => {
    if (role !== "owner" && role !== "operator") { publishCardsWaiting(0); return undefined; }
    let readAt = 0;
    const read = () => {
      if (Date.now() - readAt < readGapMs) return;
      readAt = Date.now();
      agentsApi.glance().then((glance) => publishCardsWaiting(glance.cardsWaiting), () => undefined);
    };
    read();
    const shown = () => { if (document.visibilityState === "visible") read(); };
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, [role]);
}
