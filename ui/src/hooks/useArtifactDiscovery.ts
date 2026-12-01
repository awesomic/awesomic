import { useEffect, useMemo, useState } from "react";
import { type ArtifactDiscoveryResponse, discoverArtifacts } from "@/api/artifact-discovery";
import { useSessionFiles } from "@/hooks/use-session-files";
import { selectRunSettledSeq, useChatSessionStore } from "@/stores/chat-session-store";
import {
  PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY,
  type PreviewNavigationSlidePathAuthority,
} from "../lib/preview-navigation";

export interface ArtifactDiscoveryState extends ArtifactDiscoveryResponse {
  slidePathAuthority: PreviewNavigationSlidePathAuthority;
}

const EMPTY: ArtifactDiscoveryState = {
  previews: [],
  downloads: [],
  items: [],
  preferredPath: null,
  preferredDownloadPath: null,
  preferredItem: null,
  manifestPreferredPath: null,
  slidePathAuthority: PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY.WORKSPACE_FALLBACK,
};

interface ArtifactDiscoverySnapshot {
  sessionId: string;
  result: ArtifactDiscoveryState;
}

/** Never expose a prior session's discovery result while the next fetch is pending. */
export function artifactDiscoveryForSession(
  snapshot: ArtifactDiscoverySnapshot | null,
  sessionId: string | null,
): ArtifactDiscoveryState {
  return snapshot?.sessionId === sessionId ? snapshot.result : EMPTY;
}

export function latestDiscoveryRelevantSeq(
  files: ReadonlyMap<string, { path: string; seq: number; deletedAt: string | null }>,
): number {
  let latest = 0;
  for (const file of files.values()) {
    const lower = file.path.toLowerCase();
    if (
      lower === "somic-artifacts.json" ||
      lower.endsWith("/somic-artifacts.json") ||
      lower === "artifact.json" ||
      /\.(?:html?|zip|pdf|pptx|docx|xlsx|csv)$/i.test(lower)
    ) {
      latest = Math.max(latest, file.seq);
    }
  }
  return latest;
}

export function useArtifactDiscovery(sessionId: string | null): ArtifactDiscoveryState {
  const files = useSessionFiles();
  const relevantSeq = useMemo(() => latestDiscoveryRelevantSeq(files), [files]);
  // Completion-driven backstop: a final `file_write` can be missed/deduped on an
  // already-open SSE stream, or land before the artifact is readable. Keying an
  // extra refetch on the settle seq guarantees discovery re-runs once the run
  // halts, so an open preview converges without a manual page reload.
  const runSettledSeq = useChatSessionStore(selectRunSettledSeq);
  const [snapshot, setSnapshot] = useState<ArtifactDiscoverySnapshot | null>(null);

  useEffect(() => {
    // Both sequence values intentionally retrigger discovery without entering the request payload.
    void relevantSeq;
    void runSettledSeq;
    if (!sessionId) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    // Debounce: a burst of file-write events (e.g. 10-20 slide outputs) collapses
    // to ONE trailing discoverArtifacts call after 300 ms of quiet. The `cancelled`
    // flag still guards against a superseded in-flight response overtaking a newer one.
    const timer = globalThis.setTimeout(() => {
      void discoverArtifacts(sessionId)
        .then((r) => {
          if (!cancelled) {
            setSnapshot({
              sessionId,
              // A successful server response owns the exact slide set. When no
              // manifest exists, the server has already applied its scan fallback.
              result: {
                ...r,
                slidePathAuthority: PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY.ARTIFACT_DISCOVERY,
              },
            });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setSnapshot((current) =>
              current?.sessionId === sessionId &&
              current.result.slidePathAuthority === PREVIEW_NAVIGATION_SLIDE_PATH_AUTHORITY.ARTIFACT_DISCOVERY
                ? current
                : { sessionId, result: EMPTY },
            );
          }
        });
    }, 300);
    return () => {
      cancelled = true;
      globalThis.clearTimeout(timer);
    };
  }, [sessionId, relevantSeq, runSettledSeq]);

  return artifactDiscoveryForSession(snapshot, sessionId);
}
