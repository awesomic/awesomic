import { Info } from "lucide-react";
import type { ReactElement } from "react";
import { Alert, AlertDescription, AlertTitle, Button } from "@/components/ui";
import { BRIEF_COPY } from "./copy";

/**
 * The planner was switched off while this plan was open (#4710): it plans
 * nothing more, and the person's request can still go out with what they
 * told it so far, as "Build from my request" sends it. Nothing goes out until
 * they press the button.
 */
export function PlannerSwitchedOffCard({ busy, onSend }: { busy: boolean; onSend: () => void }): ReactElement {
  return (
    <Alert>
      <Info aria-hidden="true" />
      <AlertTitle>{BRIEF_COPY.switchedOffHeading}</AlertTitle>
      <AlertDescription className="flex flex-col gap-3">
        <p>{BRIEF_COPY.switchedOff}</p>
        <div>
          <Button type="button" size="sm" className="phone:w-full" disabled={busy} onClick={onSend}>
            {BRIEF_COPY.sendMyRequest}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}
