import { cva } from "class-variance-authority";
import { Plug } from "lucide-react";
import type { ComponentType, ReactElement } from "react";
import { ClaudeCodeIcon, CodexIcon, CursorBrandIcon, GoogleDeepMindIcon, OpenCodeIcon } from "@/components/icons";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { type ExternalClientBrand, externalClientBrand, externalClientName } from "@/lib/external-client-brand";

export interface ExternalOrigin {
  clientLabel: string;
}

const CLIENT_LOGOS: Record<ExternalClientBrand, ComponentType<{ className?: string }>> = {
  claude: ClaudeCodeIcon,
  codex: CodexIcon,
  cursor: CursorBrandIcon,
  opencode: OpenCodeIcon,
  gemini: GoogleDeepMindIcon,
};

const externalOriginBadgeVariants = cva("inline-flex shrink-0 items-center justify-center text-muted-foreground", {
  variants: {
    // The desktop chat header rings the plug like the phone header's sidebar
    // button; lists and phones keep the bare glyph.
    ringed: {
      true: "size-6 rounded-full border border-border bg-background shadow-xs phone:size-auto phone:rounded-none phone:border-0 phone:bg-transparent phone:shadow-none",
      false: "",
    },
  },
  defaultVariants: { ringed: false },
});

/**
 * A chat started from another agent app over MCP: a muted plug wherever the
 * chat is listed or opened, ringed in the desktop chat header. Hovering it says
 * "Started from" with that app's logo; an app without a known logo is named instead.
 */
export function ExternalOriginBadge({
  origin,
  ringed = false,
  className,
}: {
  origin?: ExternalOrigin | null | undefined;
  ringed?: boolean;
  className?: string;
}): ReactElement | null {
  if (!origin) return null;

  const name = externalClientName(origin.clientLabel);
  const brand = externalClientBrand(origin.clientLabel);
  const Logo = brand ? CLIENT_LOGOS[brand] : null;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label={`Started from ${name}`}
          data-testid="external-origin-badge"
          // The header plug stands alone, so a keyboard can reach its tooltip; in
          // a list it sits inside the row's own button, whose name already carries it.
          tabIndex={ringed ? 0 : undefined}
          className={cn(externalOriginBadgeVariants({ ringed }), className)}
        >
          <Plug className="size-3" aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent>
        <span className="flex items-center gap-1.5">
          Started from
          {Logo ? <Logo className="size-3.5" /> : <span>{name}</span>}
        </span>
      </TooltipContent>
    </Tooltip>
  );
}

export function ExternalMessageVia({ origin }: { origin?: ExternalOrigin | null | undefined }): ReactElement | null {
  if (!origin) return null;

  return (
    <p className="flex max-w-full items-center justify-end gap-1 text-xs text-muted-foreground">
      <span className="shrink-0">via</span>
      <span className="max-w-48 truncate">{externalClientName(origin.clientLabel)}</span>
    </p>
  );
}
