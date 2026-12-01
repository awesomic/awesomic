import { useCallback, useState } from "react";
import type { ProjectFileReadySignal } from "./use-trusted-preview-selection";

export function nextProjectFileReadySignal(
  current: ProjectFileReadySignal | null,
  ready: { sessionId: string; paths: readonly string[] },
): ProjectFileReadySignal {
  return {
    nonce: (current?.nonce ?? 0) + 1,
    sessionId: ready.sessionId,
    paths: ready.paths,
  };
}

export function useProjectFileReadySignal(): {
  projectFileReadySignal: ProjectFileReadySignal | null;
  signalProjectFileReady: (ready: { sessionId: string; paths: readonly string[] }) => void;
} {
  const [projectFileReadySignal, setProjectFileReadySignal] = useState<ProjectFileReadySignal | null>(null);
  const signalProjectFileReady = useCallback((ready: { sessionId: string; paths: readonly string[] }) => {
    setProjectFileReadySignal((current) => nextProjectFileReadySignal(current, ready));
  }, []);

  return { projectFileReadySignal, signalProjectFileReady };
}
