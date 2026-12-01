import { cva, type VariantProps } from "class-variance-authority";
import { Briefcase } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/lib/utils";

/** "Client task · Acme": a Marketplace talent's view of a client's project or chat. */
export function clientTaskLabel(clientName: string | null | undefined): string | null {
  const name = clientName?.trim();
  return name ? `Client task · ${name}` : null;
}

const clientTaskLabelVariants = cva("text-muted-foreground", {
  variants: {
    variant: {
      // Where the row has room (desktop Recents): the words, taking only the width the name leaves, so
      // the name beside it keeps its own (`flex-auto` or no `flex-1`, never `flex-1`'s zero basis).
      text: "min-w-0 basis-0 grow-100 truncate",
      // Narrow rows (the sidebar rail, the phone drawer and the phone Recents row): a cut-off "Client task · Br…" would
      // drop the client's name, so a fixed glyph names it in its tooltip and accessible name.
      icon: "inline-flex shrink-0 items-center justify-center",
    },
  },
  defaultVariants: { variant: "text" },
});

/** Marks a row as a client's project or chat; renders nothing outside one. */
export function ClientTaskLabel({
  clientName,
  variant = "text",
  className,
}: {
  clientName: string | null | undefined;
  variant?: NonNullable<VariantProps<typeof clientTaskLabelVariants>["variant"]>;
  className?: string;
}) {
  const label = clientTaskLabel(clientName);
  if (!label) return null;
  const classes = cn(clientTaskLabelVariants({ variant }), className);
  if (variant === "text") return <span className={classes}>{label}</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span role="img" aria-label={label} data-testid="client-task-label" className={classes}>
          <Briefcase className="size-3" aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
