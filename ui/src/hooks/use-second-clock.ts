import { useSyncExternalStore } from "react";

export const SECOND_CLOCK_TICK_MS = 1_000;

/**
 * One wall clock, ticking once a second, shared by every live elapsed-time
 * label on screen: a chat with a running status, a pending row and a few
 * sub-agent cards wakes the page once a second instead of once per label. It
 * runs only while something subscribes; a hidden tab's labels unsubscribe with
 * their effects, so it stops there too.
 */
let nowMs = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === null) {
    nowMs = Date.now();
    timer = setInterval(() => {
      nowMs = Date.now();
      for (const notify of listeners) notify();
    }, SECOND_CLOCK_TICK_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
  };
}

function getSnapshot(): number {
  // Nothing ticks it while unsubscribed: a first render reads a fresh time, at most a second old,
  // and two reads within one render still agree.
  if (timer === null && Math.abs(Date.now() - nowMs) >= SECOND_CLOCK_TICK_MS) nowMs = Date.now();
  return nowMs;
}

function subscribeNever(): () => void {
  return () => {};
}

/** The current time, updated once a second while `live`; a settled label passes `false` and never wakes. */
export function useSecondClock(live = true): number {
  return useSyncExternalStore(live ? subscribe : subscribeNever, getSnapshot, getSnapshot);
}
