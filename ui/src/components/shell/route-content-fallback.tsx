/**
 * The spinner that fills the shell's content area while a route there loads. Unlike the app-level
 * full-screen placeholder it leaves the sidebar and tab strip on screen.
 */
export function RouteContentFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center">
      <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
    </div>
  );
}
