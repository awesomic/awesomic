import { Eye } from "lucide-react";
import type { ReactElement } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui";

/** Shown above the disabled composer when the user can only view this chat's project. */
export function ViewerComposerNotice(): ReactElement {
  return (
    <Alert role="status">
      <Eye aria-hidden="true" />
      <AlertTitle>You're a viewer in this project</AlertTitle>
      <AlertDescription className="text-pretty">
        Ask the project owner for edit access to chat with the agent.
      </AlertDescription>
    </Alert>
  );
}
