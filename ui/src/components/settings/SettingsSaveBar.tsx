import { cva } from "class-variance-authority";
import { useId } from "react";
import { CheckIcon } from "@/components/icons";
import { Button } from "@/components/ui";
import { SAVE_STATUS_LABELS, type SettingsSaveStatus } from "./settings-save-status";

const statusText = cva("inline-flex items-center gap-1 text-xs", {
  variants: {
    status: {
      saving: "text-muted-foreground",
      unsaved: "text-foreground",
      saved: "text-muted-foreground",
      clean: "text-muted-foreground",
    },
  },
});

/**
 * A settings form's submit row: Save plus a line that says why Save is or isn't available,
 * so an untouched form reads "No changes to save" rather than a grey button that ignores clicks.
 */
export function SettingsSaveBar({
  status,
  disabled = false,
  size = "default",
}: {
  status: SettingsSaveStatus;
  /** Holds Save off for work the status does not cover (an avatar removal in flight). */
  disabled?: boolean;
  size?: "default" | "sm";
}) {
  const statusId = useId();
  return (
    <div className="flex items-center justify-end gap-3">
      {/* Not a live region: it would speak "Unsaved changes" on the first keystroke, and the save
          toast already announces the result. It describes the button instead. */}
      <p id={statusId} data-slot="save-status" className={statusText({ status })}>
        {status === "saved" ? <CheckIcon className="size-3.5" /> : null}
        {status === "saving" ? null : SAVE_STATUS_LABELS[status]}
      </p>
      <Button type="submit" size={size} disabled={disabled || status !== "unsaved"} aria-describedby={statusId}>
        {status === "saving" ? SAVE_STATUS_LABELS.saving : "Save"}
      </Button>
    </div>
  );
}
