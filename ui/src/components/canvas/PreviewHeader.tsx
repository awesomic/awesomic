import type { ReactElement } from "react";
import { MonitorIcon, PhoneIcon, TabletIcon } from "@/components/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { usePreviewStore, type Viewport } from "@/stores/preview-store";

interface PreviewViewportSwitchProps {
  disabled?: boolean;
}

export function PreviewViewportSwitch({ disabled = false }: PreviewViewportSwitchProps): ReactElement {
  const viewport = usePreviewStore((s) => s.viewport);
  const setViewport = usePreviewStore((s) => s.setViewport);

  return (
    <div
      role="radiogroup"
      aria-label="Preview viewport"
      className="inline-flex items-center gap-0.5 rounded-md border border-border bg-surface p-0.5"
    >
      <ViewportButton
        active={viewport === "desktop"}
        onClick={() => setViewport("desktop")}
        label="Desktop"
        disabled={disabled}
      >
        <MonitorIcon className="size-3.5" />
      </ViewportButton>
      <ViewportButton
        active={viewport === "tablet"}
        onClick={() => setViewport("tablet")}
        label="Tablet"
        disabled={disabled}
      >
        <TabletIcon className="size-3.5" />
      </ViewportButton>
      <ViewportButton
        active={viewport === "mobile"}
        onClick={() => setViewport("mobile")}
        label="Mobile"
        disabled={disabled}
      >
        <PhoneIcon className="size-3.5" />
      </ViewportButton>
    </div>
  );
}

function ViewportButton({
  active,
  onClick,
  label,
  disabled,
  children,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  disabled?: boolean;
  children: ReactElement;
}): ReactElement {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          role="radio"
          aria-checked={active}
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
          className={cn(
            "inline-flex size-6 cursor-pointer items-center justify-center rounded transition-colors",
            active ? "bg-accent-muted text-foreground" : "text-muted-foreground hover:text-foreground",
            "disabled:cursor-not-allowed",
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export const VIEWPORT_WIDTHS_PX: Record<Viewport, number | null> = {
  desktop: null,
  tablet: 768,
  mobile: 375,
};
