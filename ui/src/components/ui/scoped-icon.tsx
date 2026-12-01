import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";
import type { ComponentType } from "react";
import { useDesignStyle } from "./style-scope";

/**
 * One icon in both icon sets: the Mira icon (Lucide or the app's own registry)
 * under Mira, Hugeicons under Maia (preset bbVKEbb). A component shared by
 * Mira and Maia pages names both, so each page draws the set its style ships with.
 */
export function ScopedIcon({
  lucide: MiraIcon,
  hugeicons,
  className,
  "data-icon": dataIcon,
}: {
  lucide: ComponentType<{ className?: string | undefined; "data-icon"?: string | undefined }>;
  hugeicons: IconSvgElement;
  className?: string | undefined;
  /** A button's icon slot (`inline-start` / `inline-end`), which sets the button's padding on that side. */
  "data-icon"?: "inline-start" | "inline-end" | undefined;
}) {
  const style = useDesignStyle();
  if (style === "maia")
    return (
      <HugeiconsIcon icon={hugeicons} strokeWidth={2} className={className} data-icon={dataIcon} aria-hidden="true" />
    );
  return <MiraIcon className={className} data-icon={dataIcon} />;
}
