import { buildFileUrl } from "../api/cwd-files";

export interface PublicPreviewNeighborState {
  previous: boolean;
  next: boolean;
}

export interface PublicPreviewNeighborSnapshot extends PublicPreviewNeighborState {
  sessionId: string | null;
  previousPath: string | null;
  nextPath: string | null;
}

type PublicPreviewFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export function buildCredentialFreePublicPreviewUrl(sessionId: string, path: string): string {
  return buildFileUrl(sessionId, path);
}

export function publicPreviewNeighborsForPaths(
  snapshot: PublicPreviewNeighborSnapshot,
  sessionId: string,
  previousPath: string | null,
  nextPath: string | null,
): PublicPreviewNeighborState {
  if (snapshot.sessionId !== sessionId || snapshot.previousPath !== previousPath || snapshot.nextPath !== nextPath) {
    return { previous: false, next: false };
  }
  return { previous: snapshot.previous, next: snapshot.next };
}

export async function probePublicPreviewNeighbors(
  sessionId: string,
  previousPath: string | null,
  nextPath: string | null,
  signal: AbortSignal,
  fetcher: PublicPreviewFetch = fetch,
  requestInit: RequestInit = {},
): Promise<PublicPreviewNeighborState> {
  const probe = async (path: string | null): Promise<boolean> => {
    if (!path) return false;
    const headers = new Headers(requestInit.headers);
    headers.set("Range", "bytes=0-0");
    const res = await fetcher(buildCredentialFreePublicPreviewUrl(sessionId, path), {
      ...requestInit,
      cache: "no-store",
      headers,
      signal,
    }).catch(() => null);
    return res?.ok ?? false;
  };
  const [previous, next] = await Promise.all([probe(previousPath), probe(nextPath)]);
  return { previous, next };
}
