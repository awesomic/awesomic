import { X } from "lucide-react";
import type { ReactElement } from "react";
import { Button } from "@/components/ui";

/**
 * Pill shown above a Desktop preview whose page is phone-sized: says so and
 * offers Mobile mode. It never switches the mode by itself.
 */
export function PhoneScreenHint({
  width,
  onOpenMobile,
  onDismiss,
}: {
  width: number;
  onOpenMobile: () => void;
  onDismiss: () => void;
}): ReactElement {
  return (
    <div className="flex h-9 items-center gap-2 rounded-full border border-border bg-background py-1 pr-1 pl-3.5 text-xs text-muted-foreground shadow-sm">
      <span className="whitespace-nowrap">Looks like a phone screen · {width}px</span>
      <Button size="xs" className="rounded-full" onClick={onOpenMobile}>
        Open in Mobile
      </Button>
      <Button size="icon-xs" variant="ghost" className="rounded-full" aria-label="Dismiss" onClick={onDismiss}>
        <X />
      </Button>
    </div>
  );
}
