import { type ReactElement, useEffect, useState } from "react";
import type { PreviewRendererProps } from "./renderer-utils";
import { authHeaders, buildFileUrl } from "./renderer-utils";

export function JsonPreview({ sessionId, path }: PreviewRendererProps): ReactElement {
  const [content, setContent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const url = buildFileUrl(sessionId, path);
    const controller = new AbortController();
    setContent(null);
    setError(null);

    void fetch(url, {
      cache: "no-store",
      credentials: "include",
      headers: authHeaders(),
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to load (${res.status})`);
        return res.text();
      })
      .then((text) => {
        if (!controller.signal.aborted) {
          try {
            setContent(JSON.stringify(JSON.parse(text), null, 2));
          } catch {
            setContent(text);
          }
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Failed to load");
        }
      });

    return () => controller.abort();
  }, [sessionId, path]);

  if (error) {
    return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">{error}</div>;
  }

  if (!content) {
    return <div className="flex h-full items-center justify-center text-xs text-muted-foreground">Loading…</div>;
  }

  return (
    <div className="h-full overflow-auto bg-background p-3">
      <pre className="whitespace-pre-wrap break-words font-mono text-xs text-foreground">{content}</pre>
    </div>
  );
}
