import { useEffect } from "react";
import { useMessageResultStore } from "../../../stores/message-result-store";
import { type DrawnResultCard, firstResultMessageId, latestResultMessageId } from "./covered-files";

/**
 * Tells the store which reply holds a chat's newest card (next-step buttons) and oldest card
 * (confetti). Two renderers feed one chat, the earlier sessions (`history`) and the session on
 * screen (`live`); each clears only its own half, and only for its own chat.
 */
export function useResultCardSlots(
  taskId: string | undefined,
  cards: readonly DrawnResultCard[],
  source: "history" | "live",
): void {
  const latest = latestResultMessageId(cards);
  const first = firstResultMessageId(cards);
  const setSlots = useMessageResultStore((state) => state.setSlots);
  useEffect(() => {
    if (!taskId) return;
    const key = (name: "Latest" | "First") => `${source}${name}` as const;
    setSlots(taskId, { [key("Latest")]: latest, [key("First")]: first });
    return () => setSlots(taskId, { [key("Latest")]: null, [key("First")]: null });
  }, [taskId, latest, first, source, setSlots]);
}
