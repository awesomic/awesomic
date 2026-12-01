import { subscribeUserChatEvents, type UserChatEvent } from "../../api/chat-events";
import { listChats } from "../../api/chats";
import type { PeopleRow } from "./people-row";
import { foldThreadsIntoGroups } from "./recents-model";

const EMPTY: { key: string; rows: PeopleRow[]; error: boolean; requestedAt: number } = {
  key: "",
  rows: [],
  error: false,
  requestedAt: 0,
};
let snapshot = EMPTY;
let identity = "";
let release: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let badgesTimer: ReturnType<typeof setTimeout> | undefined;
let inFlight: Promise<void> | undefined;
let refreshAgain = false;
let initialLoadPending = false;
let readyTimer: ReturnType<typeof setTimeout> | undefined;
// Longest the first snapshot waits for the stream's readiness (e.g. the worker's Redis is down and it sends nothing).
const READY_TIMEOUT_MS = 3000;
const listeners = new Set<() => void>();
const ACTIVITY_DEBOUNCE_MS = 300;
// `badges_stale` fires on every run-summary write, so a working agent sends a steady trickle of them.
const BADGES_STALE_DEBOUNCE_MS = 2000;
export const getPeopleRecentsSnapshot = () => snapshot;
export function refreshPeopleRecents() {
  if (!identity) return;
  // Any list request issued now already covers a badge hint that is still waiting for its window.
  clearTimeout(badgesTimer);
  badgesTimer = undefined;
  if (inFlight) {
    refreshAgain = true;
    return;
  }
  const key = identity;
  const requestedAt = Date.now();
  inFlight = listChats()
    .then(
      (result) => {
        if (key !== identity) return;
        snapshot = {
          key,
          rows: foldThreadsIntoGroups([...result.agents, ...result.groups, ...result.direct]),
          error: false,
          requestedAt,
        };
      },
      () => {
        if (key !== identity) return;
        // Stale while error: a failed refresh keeps the last list that answered (rows and time), so a confirmed pin does not vanish.
        const kept = snapshot.key === key ? snapshot : undefined;
        snapshot = { key, rows: kept?.rows ?? [], error: true, requestedAt: kept?.requestedAt ?? 0 };
      },
    )
    .finally(() => {
      if (key !== identity) return;
      inFlight = undefined;
      for (const listener of listeners) listener();
      if (refreshAgain) {
        refreshAgain = false;
        refreshPeopleRecents();
      }
    });
}
/**
 * A session that signed in by cookie alone has no token: the list still loads, only the live stream (and so the
 * refresh on a new message) needs one.
 */
export function subscribePeopleRecents(key: string, token: string | null, listener: () => void) {
  if (identity !== key) {
    release?.();
    clearTimeout(timer);
    clearTimeout(badgesTimer);
    badgesTimer = undefined;
    identity = key;
    snapshot = EMPTY;
    inFlight = undefined;
    refreshAgain = false;
    // With a token, wait for the stream's first open before taking the snapshot. That closes the
    // window where the REST response could finish before the server had subscribed this client.
    initialLoadPending = Boolean(token);
    clearTimeout(readyTimer);
    readyTimer = token
      ? setTimeout(() => {
          // A list that another refresh already loaded or is loading needs no backstop; readiness still refreshes it.
          // Readiness stays pending: when the stream does confirm, the list is read again, so an update that
          // landed between this snapshot and the subscription still shows.
          if (!initialLoadPending || inFlight || snapshot !== EMPTY) return;
          refreshPeopleRecents();
        }, READY_TIMEOUT_MS)
      : undefined;
    const scheduleRefresh = () => {
      clearTimeout(timer);
      timer = setTimeout(refreshPeopleRecents, ACTIVITY_DEBOUNCE_MS);
    };
    // Trailing, one request per window: a hint inside a pending window joins it instead of pushing it back, so a
    // steady trickle cannot starve the refresh.
    const scheduleBadgesRefresh = () => {
      badgesTimer ??= setTimeout(refreshPeopleRecents, BADGES_STALE_DEBOUNCE_MS);
    };
    const onEvent = (event: UserChatEvent) => {
      if (event.type === "connected" || event.type === "reconnected") {
        if (initialLoadPending) {
          initialLoadPending = false;
          clearTimeout(readyTimer);
          refreshPeopleRecents();
        } else if (event.type === "reconnected") {
          scheduleRefresh();
        }
      } else if (event.type === "badges_stale") scheduleBadgesRefresh();
      else if (["chat_activity", "chat_member", "membership_changed", "chat_membership_changed"].includes(event.type))
        scheduleRefresh();
      else if (event.type === "disconnected" && initialLoadPending) {
        // A failed first attempt cannot have a live subscription. Load a usable
        // snapshot now; a later first open/reconnect still refreshes it again.
        initialLoadPending = false;
        clearTimeout(readyTimer);
        refreshPeopleRecents();
      }
    };
    const streamRelease = token ? subscribeUserChatEvents(token, onEvent) : () => {};
    window.addEventListener("studio:chat-notifications-changed", scheduleRefresh);
    release = () => {
      streamRelease();
      window.removeEventListener("studio:chat-notifications-changed", scheduleRefresh);
    };
    if (!token) refreshPeopleRecents();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) {
      release?.();
      release = undefined;
      clearTimeout(timer);
      clearTimeout(badgesTimer);
      badgesTimer = undefined;
      refreshAgain = false;
      initialLoadPending = false;
      clearTimeout(readyTimer);
      identity = "";
      snapshot = EMPTY;
      inFlight = undefined;
    }
  };
}
