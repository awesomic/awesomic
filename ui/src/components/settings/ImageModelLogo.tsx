import type { ReactElement } from "react";
import { ByteDanceIcon, FluxIcon, GoogleDeepMindIcon, OpenAIBrandIcon } from "@/components/icons";
import { cn } from "@/components/ui/cn";
import type { ImageModelOption } from "@/lib/image-models";

type BrandIcon = (props: { className?: string }) => ReactElement;

export const IMAGE_MODEL_BRAND_ICONS: Record<ImageModelOption["brand"], BrandIcon> = {
  google: GoogleDeepMindIcon,
  openai: OpenAIBrandIcon,
  "black-forest-labs": FluxIcon,
  "bytedance-seed": ByteDanceIcon,
};

export function ImageModelLogo({ model, className }: { model: ImageModelOption; className?: string }): ReactElement {
  const Icon = IMAGE_MODEL_BRAND_ICONS[model.brand];

  return (
    <span
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-background",
        className,
      )}
    >
      <Icon className="size-5" />
    </span>
  );
}
