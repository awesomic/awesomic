import { ArrowRight } from "lucide-react";
import type { ReactElement } from "react";
import { ArrowRight02Icon } from "@/components/maia/hugeicons";
import { Button } from "@/components/ui";
import { ScopedIcon } from "@/components/ui/scoped-icon";

/** The pill-shaped "Send →" action shared by chat composers; its arrow follows the surface's style. */
export function ChatSendButton({
  type = "submit",
  disabled,
  label = "Send",
  onClick,
  className,
}: {
  type?: "submit" | "button";
  disabled?: boolean;
  label?: string;
  onClick?: () => void;
  className?: string;
}): ReactElement {
  return (
    <Button type={type} size="composer" className={className} disabled={disabled} onClick={onClick}>
      {label}
      <ScopedIcon lucide={ArrowRight} hugeicons={ArrowRight02Icon} className="size-4" />
    </Button>
  );
}
