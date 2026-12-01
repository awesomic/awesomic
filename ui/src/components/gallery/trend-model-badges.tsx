import { Link } from "react-router-dom";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { resolveTrendModel } from "@/lib/trend-models";
import { trendsModelHref } from "@/lib/trends-url-state";

/** A card shows at most this many model/agent logos. */
const MAX_CARD_MODELS = 3;

interface TrendModelBadgesProps {
  models: readonly string[] | undefined;
  className?: string;
}

/**
 * Up to three logos of the models and agents a trend was made with. Each logo
 * opens Trends filtered by that model; its name is in a tooltip and in
 * screen-reader text. An id without a logo shows its initial.
 */
export function TrendModelBadges({ models, className }: TrendModelBadgesProps) {
  const shown = (models ?? []).slice(0, MAX_CARD_MODELS).map(resolveTrendModel);
  if (shown.length === 0) return null;
  return (
    <TooltipProvider delayDuration={200}>
      <ul aria-label="Made with" className={cn("flex items-center gap-1", className)}>
        {shown.map(({ id, label, Logo }) => (
          <li key={id} className="flex">
            <Tooltip>
              <TooltipTrigger asChild>
                <Link
                  to={trendsModelHref(id)}
                  className="flex size-6 items-center justify-center rounded-full border border-border bg-background text-xs font-semibold text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {Logo ? (
                    <Logo className="size-3.5" />
                  ) : (
                    <span aria-hidden="true">{label.charAt(0).toUpperCase()}</span>
                  )}
                  <span className="sr-only">{`Show trends made with ${label}`}</span>
                </Link>
              </TooltipTrigger>
              <TooltipContent side="top" sideOffset={4}>
                {label}
              </TooltipContent>
            </Tooltip>
          </li>
        ))}
      </ul>
    </TooltipProvider>
  );
}
