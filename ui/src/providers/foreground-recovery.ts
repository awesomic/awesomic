/**
 * Shared iOS foreground policy for SSE streams. An EventSource may still
 * report OPEN after the app was suspended, so an open stream becomes stale
 * only after this interval; a closed stream always recovers immediately.
 */
export const EVENT_STREAM_BACKGROUND_STALE_MS = 5_000;

export function shouldRecoverForegroundStream({
  isOpen,
  hiddenDurationMs,
}: {
  isOpen: boolean;
  hiddenDurationMs: number;
}): boolean {
  return !isOpen || hiddenDurationMs > EVENT_STREAM_BACKGROUND_STALE_MS;
}

/**
 * A visible chat whose stream has heard nothing — not even the server's 10 s
 * keepalive — for this long is stranded. A phone that switches Wi-Fi to
 * cellular, or a proxy that drops the path, leaves the EventSource OPEN with
 * no error and no visibility change, so silence is the only signal.
 */
export const EVENT_STREAM_SILENT_STALE_MS = 30_000;

export function shouldRecoverSilentStream({
  heartbeatSeen,
  silentForMs,
}: {
  /** Only a stream that has sent a keepalive proves the server sends them. */
  heartbeatSeen: boolean;
  silentForMs: number;
}): boolean {
  return heartbeatSeen && silentForMs > EVENT_STREAM_SILENT_STALE_MS;
}

/**
 * A stream that heard an event or keepalive this recently is still flowing:
 * the server sends a keepalive every 10 s, so a gap past this proves nothing
 * reached the page while it was away.
 */
export const EVENT_STREAM_RETURN_FRESH_MS = 12_000;

export interface ChatStreamLiveness {
  isOpen: boolean;
  /** Time since the stream's last event or keepalive. */
  silentForMs: number;
}

/**
 * On a return, keep the chat stream (and skip the history refetch) only when
 * it is OPEN, the user was away briefly, and it was still hearing events or
 * keepalives. An OPEN readyState alone proves nothing — iOS leaves a
 * suspended socket zombie-OPEN — so a stale signal reconnects even after a
 * short trip. An unknown time away (`null`) always resumes.
 */
export function shouldResumeOnReturn({
  awayMs,
  isOpen,
  silentForMs,
}: ChatStreamLiveness & { awayMs: number | null }): boolean {
  if (awayMs === null) return true;
  return (
    shouldRecoverForegroundStream({ isOpen, hiddenDurationMs: awayMs }) || silentForMs > EVENT_STREAM_RETURN_FRESH_MS
  );
}

const chatStreams = new Map<string, () => ChatStreamLiveness>();

/** Lets the chat history read the liveness of the stream the provider runs for `sessionId`. */
export function registerChatStream(sessionId: string, read: () => ChatStreamLiveness): () => void {
  chatStreams.set(sessionId, read);
  return () => {
    if (chatStreams.get(sessionId) === read) chatStreams.delete(sessionId);
  };
}

export function readChatStream(sessionId: string | null): ChatStreamLiveness {
  const read = sessionId ? chatStreams.get(sessionId) : undefined;
  return read ? read() : { isOpen: false, silentForMs: Number.POSITIVE_INFINITY };
}

/** A resume, restore, or network return this soon after another return is the same return. */
export const FOREGROUND_RETURN_DEDUPE_MS = 1_000;

export type ForegroundSignal =
  | { type: "visibilitychange"; visibilityState: DocumentVisibilityState }
  | { type: "pageshow"; persisted: boolean }
  /** Capacitor's native app lifecycle, posted on `document`. */
  | { type: "pause" }
  | { type: "resume" }
  | { type: "online" };

export interface ForegroundState {
  /** When the current trip away started; null while the user is here. */
  hiddenAt: number | null;
  lastReturnAt: number | null;
}

export interface ForegroundFold {
  state: ForegroundState;
  /** Set exactly once per return; `awayMs` is null when the time away is unknown. */
  returned: { awayMs: number | null } | null;
}

/**
 * Folds one page lifecycle signal into "the user was away" state. A hidden
 * page (or a Capacitor `pause`) starts a trip away; turning visible or a
 * Capacitor `resume` ends it with the measured time away. A `resume` without a
 * recorded hide (WKWebView can miss `visibilitychange`), a back-forward-cache
 * restore, and the network coming back are returns of unknown length; one of
 * those within a second of another return is that same return.
 */
export function foldForegroundSignal(state: ForegroundState, signal: ForegroundSignal, now: number): ForegroundFold {
  const unchanged = { state, returned: null };
  if (signal.type === "pause" || (signal.type === "visibilitychange" && signal.visibilityState === "hidden")) {
    return { state: { ...state, hiddenAt: state.hiddenAt ?? now }, returned: null };
  }
  if (signal.type === "pageshow" && !signal.persisted) return unchanged;
  const measured = signal.type === "visibilitychange" || signal.type === "resume";
  if (measured && state.hiddenAt !== null) {
    return { state: { hiddenAt: null, lastReturnAt: now }, returned: { awayMs: now - state.hiddenAt } };
  }
  // A visible page with no trip away, or the network back while still away.
  if (signal.type === "visibilitychange" || (signal.type === "online" && state.hiddenAt !== null)) return unchanged;
  if (state.lastReturnAt !== null && now - state.lastReturnAt < FOREGROUND_RETURN_DEDUPE_MS) {
    return { state: { ...state, hiddenAt: null }, returned: null };
  }
  return { state: { hiddenAt: null, lastReturnAt: now }, returned: { awayMs: null } };
}

/**
 * Calls `onReturn` each time the user comes back to the app, with how long
 * they were away (null when unknown). Signals: the web view's
 * `visibilitychange` and `pageshow`, Capacitor's `pause`/`resume` (posted on
 * `document` by the native shell from the app lifecycle), and `online`.
 */
export function subscribeAppForeground(onReturn: (awayMs: number | null) => void): () => void {
  let state: ForegroundState = {
    hiddenAt: document.visibilityState === "hidden" ? Date.now() : null,
    lastReturnAt: null,
  };
  const apply = (signal: ForegroundSignal): void => {
    const next = foldForegroundSignal(state, signal, Date.now());
    state = next.state;
    if (next.returned) onReturn(next.returned.awayMs);
  };
  const onVisibilityChange = (): void => apply({ type: "visibilitychange", visibilityState: document.visibilityState });
  const onPageShow = (event: PageTransitionEvent): void => apply({ type: "pageshow", persisted: event.persisted });
  const onPause = (): void => apply({ type: "pause" });
  const onResume = (): void => apply({ type: "resume" });
  const onOnline = (): void => apply({ type: "online" });
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.addEventListener("pause", onPause);
  document.addEventListener("resume", onResume);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("online", onOnline);
  return () => {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    document.removeEventListener("pause", onPause);
    document.removeEventListener("resume", onResume);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("online", onOnline);
  };
}
