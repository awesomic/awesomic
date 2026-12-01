import type { LucideIcon } from "lucide-react";
import type { ReactElement, ReactNode, Ref } from "react";
import { cn } from "../../lib/utils";

export function SettingsSectionHeading({
  icon: Icon,
  title,
  description,
  titleId,
  titleRef,
  focusable = false,
  className,
}: {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  titleId?: string;
  titleRef?: Ref<HTMLHeadingElement>;
  focusable?: boolean;
  className?: string;
}): ReactElement {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="flex items-center gap-2">
        <Icon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <h2
          id={titleId}
          ref={titleRef}
          tabIndex={focusable ? -1 : undefined}
          className={cn(
            "text-sm font-medium text-foreground",
            focusable && "rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          )}
        >
          {title}
        </h2>
      </div>
      {description ? <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p> : null}
    </div>
  );
}
