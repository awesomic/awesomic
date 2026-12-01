import { type LucideIcon, Upload } from "lucide-react";
import type { ReactNode } from "react";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty";

export interface OnboardingTilesProps {
  onCreateChat?: () => void;
  title?: ReactNode;
  subtitle?: ReactNode;
  icon?: LucideIcon;
}

export function OnboardingTiles({ onCreateChat, title, subtitle, icon: MediaIcon = Upload }: OnboardingTilesProps) {
  return (
    <Empty className="p-0">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <MediaIcon className="size-[18px]" />
        </EmptyMedia>
        {title && <EmptyTitle className="text-lg">{title}</EmptyTitle>}
        {subtitle && <EmptyDescription>{subtitle}</EmptyDescription>}
      </EmptyHeader>
      <EmptyContent className="max-w-2xl">
        {onCreateChat ? (
          <p className="text-xs text-muted-foreground">
            or just{" "}
            <button
              type="button"
              onClick={onCreateChat}
              className="text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
            >
              create a new chat
            </button>
          </p>
        ) : (
          <p className="text-xs text-muted-foreground">or drop files anywhere on the canvas.</p>
        )}
      </EmptyContent>
    </Empty>
  );
}
