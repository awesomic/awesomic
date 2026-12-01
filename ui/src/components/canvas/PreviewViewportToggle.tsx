import type { ReactElement } from "react";
import { MonitorIcon, PhoneIcon, TabletIcon } from "@/components/icons";
import { ToggleGroup, ToggleGroupItem, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { type PreviewSurface, usePreviewStore, type Viewport } from "@/stores/preview-store";

const VIEWPORT_OPTIONS: { value: Viewport; label: string; Icon: typeof MonitorIcon }[] = [
  { value: "desktop", label: "Desktop", Icon: MonitorIcon },
  { value: "tablet", label: "Tablet", Icon: TabletIcon },
  { value: "mobile", label: "Mobile", Icon: PhoneIcon },
];

interface PreviewViewportToggleProps {
  disabled?: boolean;
  /** Whose scale the "57%" readout shows: the split pane or the fullscreen overlay. */
  surface?: PreviewSurface;
}

/**
 * Canonical Mira viewport switch (Desktop/Tablet/Mobile) — a connected
 * `ToggleGroup` segmented control. Replaces the legacy custom radiogroup in
 * `PreviewHeader`; shared by the split top bar and the fullscreen header.
 */
export function PreviewViewportToggle({
  disabled = false,
  surface = "split",
}: PreviewViewportToggleProps): ReactElement {
  const viewport = usePreviewStore((s) => s.viewport);
  const setViewport = usePreviewStore((s) => s.setViewport);
  const scale = usePreviewStore((s) => s.previewScaleBySurface[surface]);

  return (
    <>
      <ToggleGroup
        type="single"
        value={viewport}
        onValueChange={(next) => next && setViewport(next as Viewport)}
        variant="outline"
        spacing={0}
        disabled={disabled}
        aria-label="Preview viewport"
      >
        {VIEWPORT_OPTIONS.map(({ value, label, Icon }, index) => (
          <Tooltip key={value}>
            <TooltipTrigger asChild>
              <ToggleGroupItem
                value={value}
                aria-label={label}
                className={cn(
                  "size-7 px-0 text-muted-foreground aria-checked:bg-muted! aria-checked:text-foreground!",
                  // Single 1px divider between segments (drop the doubled left
                  // border on non-first items) — matches FilesViewSwitcher.
                  index > 0 && "border-l-0!",
                )}
              >
                <Icon className="size-3.5" />
              </ToggleGroupItem>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        ))}
      </ToggleGroup>
      {scale !== undefined && !disabled && (
        <span className="text-xs text-muted-foreground tabular-nums" title="Preview scale">
          {Math.round(scale * 100)}%
        </span>
      )}
    </>
  );
}
