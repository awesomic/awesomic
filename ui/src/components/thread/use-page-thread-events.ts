import { useEffect, useRef, useState } from "react";
import { getRunSummary } from "../../api/chat-agent";
import type { RunSummary } from "../../api/chat-v1-types";
import { useProjectEvents } from "../../hooks/useProjectEvents";
import { useAuthStore } from "../../stores/auth-store";
export type ThreadSignal = { taskId: string; rev: number };
/** One project stream per conversation page; cards are passive summary projections. */
export function usePageThreadEvents(
  projectId: string | undefined,
  initial: readonly RunSummary[],
  visibleThreadId: string | null,
  onUnknownThread?: (() => void) | undefined,
) {
  const access = useAuthStore((state) => state.accessGeneration);
  const key = `${projectId ?? ""}:${access}`;
  const [summaries, setSummaries] = useState<Record<string, RunSummary>>({}),
    [signal, setSignal] = useState<ThreadSignal | null>(null),
    [connected, setConnected] = useState(false);
  const revisions = useRef(new Map<string, number>()),
    currentProject = useRef(key);
  currentProject.current = key;
  const initialRef = useRef(initial);
  initialRef.current = initial;
  useEffect(() => {
    currentProject.current = key;
    revisions.current.clear();
    setSummaries({});
    setSignal(null);
    setConnected(false);
  }, [key]);
  useProjectEvents(
    projectId,
    (event) => {
      if (
        event.type !== "thread_summary" ||
        typeof event.payload.task_id !== "string" ||
        typeof event.payload.rev !== "number"
      )
        return;
      const id = event.payload.task_id,
        rev = event.payload.rev;
      const base = initialRef.current.find((run) => run.taskId === id)?.rev ?? 0;
      if (rev <= Math.max(revisions.current.get(id) ?? 0, base)) return;
      revisions.current.set(id, rev);
      if (id === visibleThreadId) setSignal({ taskId: id, rev });
      if (!initialRef.current.some((run) => run.taskId === id)) {
        // Parent message refresh discovers only authorized threads; never fetch foreign summaries.
        onUnknownThread?.();
        return;
      }
      const requestedProject = key;
      void getRunSummary(id)
        .then((run) => {
          if (!run || currentProject.current !== requestedProject) return;
          setSummaries((old) => (old[id] && old[id].rev >= run.rev ? old : { ...old, [id]: run }));
        })
        .catch(() => {
          if (currentProject.current === requestedProject && revisions.current.get(id) === rev)
            revisions.current.delete(id);
        });
    },
    true,
    setConnected,
    key,
  );
  return { summaries, signal, connected };
}
