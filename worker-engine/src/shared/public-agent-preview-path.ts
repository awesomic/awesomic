/**
 * The Studio share page for one session file: the UI route
 * `/share/agent/:sessionId/preview?file=<path>` (`ui/src/App.tsx`), which shows
 * the file inside a sandboxed frame under Studio's own header. Origin-relative,
 * so it resolves against whichever Studio host the browser is on.
 */
export function publicAgentPreviewPath(sessionId: string, file: string): string {
  return `/share/agent/${encodeURIComponent(sessionId)}/preview?${new URLSearchParams({ file })}`;
}
