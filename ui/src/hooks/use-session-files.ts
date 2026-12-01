import { useMemo } from "react";
import type { TaskConversationItem } from "@/api/task-conversation";
import { type FileWriteEntry, selectFiles, useChatSessionStore } from "@/stores/chat-session-store";
import { useTaskConversationStore } from "@/stores/task-conversation-store";

/**
 * The active session's files: its loaded REST `file` rows overlaid by the live
 * stream's file writes, the higher seq winning. Returns the live map itself
 * when no loaded row adds or replaces anything.
 */
export function mergeSessionFiles(
  items: readonly TaskConversationItem[] | undefined,
  sessionId: string | null,
  liveFiles: ReadonlyMap<string, FileWriteEntry>,
): ReadonlyMap<string, FileWriteEntry> {
  if (!items || !sessionId) return liveFiles;
  let merged: Map<string, FileWriteEntry> | null = null;
  for (const item of items) {
    if (item.type !== "file" || item.sourceSessionId !== sessionId) continue;
    const current = (merged ?? liveFiles).get(item.path);
    if (current && current.seq >= item.seq) continue;
    merged ??= new Map(liveFiles);
    merged.set(item.path, {
      path: item.path,
      size: item.size,
      mimeType: item.mimeType,
      deletedAt: item.deletedAt,
      seq: item.seq,
    });
  }
  return merged ?? liveFiles;
}

/** Drop-in for `useChatSessionStore(selectFiles)` that also sees files from the loaded history. */
export function useSessionFiles(): ReadonlyMap<string, FileWriteEntry> {
  const liveFiles = useChatSessionStore(selectFiles);
  const sessionId = useChatSessionStore((state) => state.sessionId);
  // The chat whose session this scope streams: several chats can be on screen at once.
  const items = useTaskConversationStore((state) =>
    sessionId ? Object.values(state.tasks).find((task) => task.activeSessionId === sessionId)?.items : undefined,
  );
  return useMemo(() => mergeSessionFiles(items, sessionId, liveFiles), [items, liveFiles, sessionId]);
}
