import { CircleAlert } from "lucide-react";
import type { ReactElement } from "react";
import { Alert, AlertDescription, AlertTitle, Button } from "@/components/ui";
import { BRIEF_COPY } from "./copy";

/**
 * Planning failed (#4710): the server's sentence says why, and nothing builds
 * until the person chooses. Try again runs the planner again; Build from my
 * request sends the request as written.
 */
export function PlannerFailureCard({
  message,
  busy,
  onTryAgain,
  onBuildFromRequest,
}: {
  message: string;
  busy: boolean;
  onTryAgain: () => void;
  onBuildFromRequest: () => void;
}): ReactElement {
  return (
    <Alert>
      <CircleAlert aria-hidden="true" />
      <AlertTitle>{BRIEF_COPY.failedHeading}</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <p>{message}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" className="phone:flex-1" disabled={busy} onClick={onTryAgain}>
            {BRIEF_COPY.tryAgain}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="phone:flex-1"
            disabled={busy}
            onClick={onBuildFromRequest}
          >
            {BRIEF_COPY.buildFromRequest}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
