import type { MessagePin, Msg } from "@/api/chat-v1-types";

/**
 * The message's pin. Production ships the UI before the worker, so for that window the worker is
 * the previous release and sends only the legacy `pinned` shape; read it as `pin` so pins stay
 * visible and Unpin still unpins.
 */
export function pinOf(message: Msg): MessagePin | undefined {
  if (message.pin) return message.pin;
  const legacy = message.pinned;
  return legacy ? { byUserId: legacy.byId, byName: legacy.byName ?? "Former member", at: legacy.at } : undefined;
}

/** `message` with no pin in either shape. */
export function withoutPin(message: Msg): Msg {
  const { pin: _pin, pinned: _pinned, ...rest } = message;
  return rest;
}

/** Newest pin first, as the server lists them. */
const byPinTime = (a: Msg, b: Msg) =>
  (pinOf(b)?.at ?? "").localeCompare(pinOf(a)?.at ?? "") || b.id.localeCompare(a.id);

/** The list with `message` in its new pin state: dropped when unpinned, placed by pin time when pinned. */
export function withPinState(pins: readonly Msg[], message: Msg): Msg[] {
  const rest = pins.filter((pin) => pin.id !== message.id);
  return pinOf(message) && !message.deleted ? [...rest, message].sort(byPinTime) : rest;
}

/**
 * What the page knows about a chat's pins: the newest pinned messages, whether that list holds
 * every pin (the server stops at its limit, and nothing is known before the first read), and the
 * messages unpinned here since, which an incomplete list cannot speak for.
 */
export type PinView = { pins: readonly Msg[]; complete: boolean; unpinned: ReadonlySet<string> };

/**
 * Feed rows carry the pin state of the chat's pinned list, so a pin made by someone else shows on
 * an older loaded row too. A row the list does not hold loses its pin only when the list is
 * complete or it was unpinned here; otherwise its own state stands. A row whose state already
 * matches stays the same object, keeping memoized rows from re-rendering.
 */
export function overlayPins(messages: readonly Msg[], view: PinView): Msg[] {
  const byId = new Map(view.pins.map((pinned) => [pinned.id, pinOf(pinned)]));
  return messages.map((message) => {
    const pin = byId.get(message.id);
    const own = pinOf(message);
    if (pin) {
      if (pin.at === own?.at && pin.byUserId === own?.byUserId) return message;
      return { ...message, pin };
    }
    if (!own || !(view.complete || view.unpinned.has(message.id))) return message;
    return withoutPin(message);
  });
}

/** The pinned count as shown: the list holds at most the server's cap, so an incomplete list reads "N+". */
export function pinCountLabel(count: number, complete: boolean): string {
  return complete ? String(count) : `${count}+`;
}
