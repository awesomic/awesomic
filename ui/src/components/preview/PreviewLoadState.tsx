import { Button } from "../ui";

export function PreviewLoadState({
  error,
  onRetry,
  loadingLabel = "Loading preview...",
}: {
  error: string | null;
  onRetry(): void;
  loadingLabel?: string;
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground">
      <span>{error ?? loadingLabel}</span>
      {error && (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}
