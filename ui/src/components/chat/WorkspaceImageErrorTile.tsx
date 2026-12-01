import type { ReactElement } from "react";
import { Alert, AlertDescription, AlertTitle, Button } from "@/components/ui";

export interface WorkspaceImageErrorTileProps {
  /** The fixed phrase for the failure. Never a path, a body or a raw message. */
  cause: string;
  /** Whether a fresh probe could change the outcome. */
  canRetry: boolean;
  onRetry: () => void;
  /** The file's own URL, for the person who wants the bytes anyway. */
  href: string;
  /** The label this surface uses for the file, e.g. "Open generated image file". */
  openLabel: string;
}

/**
 * The visible failure of a workspace image: what happened, and the two things
 * the person can do about it.
 *
 * It renders outside the image trigger — the trigger is hidden while the
 * publication has failed — and it carries no path, no server body and no raw
 * error message.
 */
export function WorkspaceImageErrorTile({
  cause,
  canRetry,
  onRetry,
  href,
  openLabel,
}: WorkspaceImageErrorTileProps): ReactElement {
  return (
    <Alert variant="destructive" className="max-w-sm">
      <AlertTitle>Image unavailable</AlertTitle>
      <AlertDescription>
        <span className="block">{cause}</span>
        <span className="mt-1 flex flex-wrap items-center gap-2">
          {canRetry ? (
            <Button type="button" variant="outline" size="xs" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
          <a href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
            {openLabel}
          </a>
        </span>
      </AlertDescription>
    </Alert>
  );
}
