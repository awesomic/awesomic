import { useEffect, useRef, useState } from "react";
import { useSessionFiles } from "@/hooks/use-session-files";
import { type FileWriteEntry, selectRunSettledSeq, useChatSessionStore } from "@/stores/chat-session-store";

export function nextWriteSeq(activeWrite: FileWriteEntry | undefined, lastSeenSeq: number): number | null {
  if (!activeWrite || activeWrite.deletedAt !== null) return null;
  return activeWrite.seq > lastSeenSeq ? activeWrite.seq : null;
}

export function shouldBumpForSettle(runSettledSeq: number, lastSettledSeq: number): boolean {
  return runSettledSeq > lastSettledSeq;
}

export function usePreviewRefreshKey(path: string): number {
  const files = useSessionFiles();
  const runSettledSeq = useChatSessionStore(selectRunSettledSeq);
  const [refreshKey, setRefreshKey] = useState(0);
  const lastSeqByPath = useRef<Record<string, number>>({});
  // Baseline at mount so an already-settled session doesn't trigger a redundant
  // refetch on open — only a settle that happens while mounted bumps the key.
  const lastSettledSeq = useRef(runSettledSeq);

  const activeWrite = files.get(path);

  useEffect(() => {
    const next = nextWriteSeq(activeWrite, lastSeqByPath.current[path] ?? 0);
    if (next === null) return;
    lastSeqByPath.current[path] = next;
    setRefreshKey((k) => k + 1);
  }, [activeWrite, path]);

  // Completion-driven backstop: refetch once when the run settles while this
  // preview is open, covering a final file_write missed/deduped on the live SSE
  // stream or that landed before the artifact became readable.
  useEffect(() => {
    if (!shouldBumpForSettle(runSettledSeq, lastSettledSeq.current)) return;
    lastSettledSeq.current = runSettledSeq;
    setRefreshKey((k) => k + 1);
  }, [runSettledSeq]);

  return refreshKey;
}
