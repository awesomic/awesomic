import { ArrowLeft } from "lucide-react";
import { forwardRef } from "react";
import { Button } from "./button";
import { cn } from "./cn";

interface MobileBottomBackButtonProps {
  label: string;
  ariaLabel: string;
  onClick: () => void;
  className?: string;
}

/** Thumb-reachable footer action for mobile full-screen/detail surfaces. */
export const MobileBottomBackButton = forwardRef<HTMLButtonElement, MobileBottomBackButtonProps>(
  function MobileBottomBackButton({ label, ariaLabel, onClick, className }, ref) {
    return (
      <footer
        data-mobile-bottom-back
        className={cn(
          "shrink-0 border-t border-border bg-background pt-2 pr-[max(0.75rem,var(--app-inset-right))] pb-[calc(var(--app-inset-bottom)+0.75rem)] pl-[max(0.75rem,var(--app-inset-left))] not-phone:hidden",
          className,
        )}
      >
        <Button
          ref={ref}
          type="button"
          variant="outline"
          size="lg"
          aria-label={ariaLabel}
          onClick={onClick}
          className="h-11! w-full justify-center gap-2 rounded-xl bg-background text-sm shadow-sm"
        >
          <ArrowLeft className="size-4" />
          {label}
        </Button>
      </footer>
    );
  },
);
