import { useEffect, useMemo } from "react";
import { PreparedPreviewDocumentCache } from "@/lib/prepared-preview-document-cache";

/**
 * The chat page's prepared-preview cache: one per session and signed-in viewer, so a cached
 * document never crosses an account or a session, disposed when it is replaced or unmounted.
 */
export function usePreparedPreviewDocumentCache(
  sessionId: string | null,
  userId: string | undefined,
  token: string | null,
): PreparedPreviewDocumentCache {
  // biome-ignore lint/correctness/useExhaustiveDependencies: cache identity is intentionally scoped to viewer/session auth
  const cache = useMemo(() => new PreparedPreviewDocumentCache(), [sessionId, userId, token]);
  useEffect(() => () => cache.dispose(), [cache]);
  return cache;
}
