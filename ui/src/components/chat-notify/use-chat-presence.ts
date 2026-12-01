import { useEffect } from "react";
import { chatNotificationsApi } from "@/api/chat-notifications";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { useAuthStore } from "@/stores/auth-store";
/**
 * Conversation-owned focus signal; server resolves thread IDs to their parent.
 * The mark mutes pushes for this chat, so it is withdrawn as soon as the viewer
 * stops looking (leaves the chat, hides the tab, focuses another app) instead
 * of lingering until its 30 s expiry.
 */
export function useChatPresence(chatId: string | null | undefined) {
  const enabled = useAuthStore((s) => isChatV1Enabled(s.user));
  const identity = useAuthStore((s) => `${s.user?.id ?? ""}:${s.accessGeneration}`);
  // biome-ignore lint/correctness/useExhaustiveDependencies: restart heartbeat when authenticated access changes.
  useEffect(() => {
    if (!enabled || !chatId) return;
    let marked = false;
    const withdraw = () => void chatNotificationsApi.clearPresence(chatId).catch(() => {});
    const clear = () => {
      if (!marked) return;
      marked = false;
      withdraw();
    };
    const heartbeat = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return clear();
      marked = true;
      // A heartbeat that lands after the withdraw would restore the mark, so withdraw again.
      void chatNotificationsApi.presence(chatId).then(
        () => marked || withdraw(),
        () => {},
      );
    };
    // Focus moving into an embedded preview iframe also fires `blur` while the
    // document keeps focus, so re-check once the focus change has settled.
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    const onBlur = () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(heartbeat, 0);
    };
    heartbeat();
    const timer = setInterval(heartbeat, 10_000);
    window.addEventListener("focus", heartbeat);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", heartbeat);
    return () => {
      clearInterval(timer);
      clearTimeout(blurTimer);
      window.removeEventListener("focus", heartbeat);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", heartbeat);
      clear();
    };
  }, [chatId, enabled, identity]);
}
