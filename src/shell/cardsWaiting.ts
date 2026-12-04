import { useSyncExternalStore } from "react";

/**
 * How many agent cards wait for this account, as the agents glance (Today, Home, Ops) or the Agents
 * page last read it (M108, audit QoL 5.4): the dock and the sidebar count them on Agents, where a
 * scheduled run's card used to wait unseen until it lapsed. It only repeats a count read there, and
 * fetches nothing.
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
