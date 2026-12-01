import { useEffect, useRef, useState } from "react";
import { subscribeUserChatEvents, type UserChatEvent } from "../../api/chat-events";
import { useAuthStore } from "../../stores/auth-store";
export function useChatEvents(enabled: boolean, onEvent: (event: UserChatEvent) => void): boolean {
  const token = useAuthStore((s) => s.token);
  const [connected, setConnected] = useState(false);
  const latest = useRef(onEvent);
  latest.current = onEvent;
  useEffect(() => {
    setConnected(false);
    if (!enabled || !token) return;
    return subscribeUserChatEvents(token, (event) => {
      if (event.type === "connected" || event.type === "reconnected") setConnected(true);
      if (event.type === "disconnected") setConnected(false);
      latest.current(event);
    });
  }, [enabled, token]);
  useEffect(() => {
    if (!enabled) return;
    const changed = () => latest.current({ type: "badges_stale", payload: {} });
    window.addEventListener("studio:chat-notifications-changed", changed);
    return () => window.removeEventListener("studio:chat-notifications-changed", changed);
  }, [enabled]);
  return enabled && !!token && connected;
}
