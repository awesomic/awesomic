import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { Msg } from "@/api/chat-v1-types";

/** How long a message jumped to from a quote stays lit. */
const HIGHLIGHT_MS = 1600;
/** The server's quote excerpt length (worker-engine `REPLY_EXCERPT_LENGTH`), ellipsis included. */
const REPLY_EXCERPT_LENGTH = 140;

/** Edit time in ms; a never-edited message sorts before any edit. */
const editStamp = (editedAt: string | null | undefined) => (editedAt ? Date.parse(editedAt) : 0);

/**
 * Quotes follow their original when the loaded original is the newer copy: a reply fetched before
 * its original was edited or deleted (an older page that a refresh does not re-read) shows the
 * original as it is now. A quote read after the cached original's last edit keeps the server's text.
 */
export function reconcileReplyQuotes(messages: readonly Msg[]): Msg[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  return messages.map((message) => {
    const quote = message.replyTo;
    const original = quote && !quote.deleted ? byId.get(quote.id) : undefined;
    if (!quote || !original) return message;
    // A delete is final, so a deleted original is never the stale copy.
    if (original.deleted) return { ...message, replyTo: { ...quote, excerpt: "", deleted: true, editedAt: null } };
    if (editStamp(original.editedAt) <= editStamp(quote.editedAt)) return message;
    const chars = [...original.body.replace(/\s+/g, " ").trim()];
    const excerpt =
      chars.length <= REPLY_EXCERPT_LENGTH
        ? chars.join("")
        : `${chars
            .slice(0, REPLY_EXCERPT_LENGTH - 1)
            .join("")
            .trimEnd()}…`;
    return { ...message, replyTo: { ...quote, excerpt, editedAt: original.editedAt } };
  });
}

/**
 * A people chat's reply state: the message being answered in the composer, and "go to the
 * original" from a reply's quote. A loaded original scrolls into view; an older one goes through
 * the `?message=` deep link, which pages back until the row exists (`useChatTarget`), and is lit
 * only once it is in the list, so the highlight is not spent while older pages load.
 */
export function useChatReply(
  chatId: string | undefined,
  messages: readonly Msg[],
  pane: RefObject<HTMLElement | null>,
) {
  const [replyTo, setReplyTo] = useState<Msg | null>(null);
  // Bumped on every Reply press, so pressing Reply again on the same message refocuses the composer.
  const [replyFocus, setReplyFocus] = useState(0);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  // An original that is not loaded yet: lit when paging brings it into the list.
  const [pendingId, setPendingId] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const navigate = useNavigate();
  const { search } = useLocation();
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new chat drops the reply being written.
  useEffect(() => {
    setReplyTo(null);
    setHighlightedId(null);
    setPendingId(null);
  }, [chatId]);
  // The original was deleted (or left the list) while the reply was being written: nothing to answer.
  useEffect(() => {
    if (replyTo && !messages.some((message) => message.id === replyTo.id && !message.deleted)) setReplyTo(null);
  }, [messages, replyTo]);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const highlight = useCallback((messageId: string) => {
    if (timer.current) clearTimeout(timer.current);
    setHighlightedId(messageId);
    timer.current = setTimeout(() => setHighlightedId(null), HIGHLIGHT_MS);
  }, []);
  useEffect(() => {
    if (!pendingId || !messages.some((message) => message.id === pendingId)) return;
    setPendingId(null);
    highlight(pendingId);
  }, [messages, pendingId, highlight]);
  const openMessage = useCallback(
    (messageId: string) => {
      const row = pane.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
      if (row) {
        setPendingId(null);
        highlight(messageId);
        row.scrollIntoView({ block: "center", behavior: "smooth" });
        return;
      }
      setPendingId(messageId);
      const params = new URLSearchParams(search);
      params.set("message", messageId);
      navigate({ search: params.toString() }, { replace: true });
    },
    [pane, search, navigate, highlight],
  );
  const startReply = useCallback((message: Msg) => {
    setReplyTo(message);
    setReplyFocus((count) => count + 1);
  }, []);
  // The bar shows the original as it is now, so an edit made meanwhile is reflected.
  const current = replyTo ? (messages.find((message) => message.id === replyTo.id) ?? replyTo) : null;
  return { replyTo: current, replyFocus, startReply, cancelReply: () => setReplyTo(null), highlightedId, openMessage };
}
