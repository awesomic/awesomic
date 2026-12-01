import { Video } from "lucide-react";
import type { ReactElement } from "react";
import {
  AlibabaIcon,
  ByteDanceIcon,
  GoogleDeepMindIcon,
  KlingIcon,
  MiniMaxIcon,
  OpenAIBrandIcon,
} from "@/components/icons";
import { cn } from "@/components/ui/cn";
import type { VideoModelOption } from "@/lib/video-models";

export const VIDEO_MODEL_BRAND_ICONS: Partial<
  Record<VideoModelOption["brand"], (props: { className?: string }) => ReactElement>
> = {
  google: GoogleDeepMindIcon,
  openai: OpenAIBrandIcon,
  bytedance: ByteDanceIcon,
  kuaishou: KlingIcon,
  minimax: MiniMaxIcon,
  alibaba: AlibabaIcon,
};

export function VideoModelLogo({ model, className }: { model: VideoModelOption; className?: string }): ReactElement {
  const Icon = VIDEO_MODEL_BRAND_ICONS[model.brand];

  return (
    <span
      className={cn(
        "inline-flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-background",
        className,
      )}
    >
      {Icon ? <Icon className="size-5" /> : <Video className="size-4 text-muted-foreground" aria-hidden="true" />}
    </span>
  );
}
