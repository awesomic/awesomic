import type { ReactElement } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { type ExternalOrigin, ExternalOriginBadge } from "../connect/ExternalOriginBadge";
import { AgentSessionStatusBadge } from "./agent-session-status-badge";

interface AgentSessionHeaderStatusProps {
  origin: ExternalOrigin | null | undefined;
  compact?: boolean;
  isBusy: boolean;
  label: string;
  /** The run ended cleanly. With `compact`, a busy or finished state shrinks to its glyph. */
  isFinished?: boolean;
  /** Desktop shows run stats in a tooltip; the mobile header has no hover, so it omits them. */
  stats?: { totalLabel: string | null; toolCount: number; fileCount: number };
}

/** The chat header's "Started from <client>" badge followed by the session status badge. */
export function AgentSessionHeaderStatus({
  origin,
  compact = false,
  isBusy,
  label,
  isFinished = false,
  stats,
}: AgentSessionHeaderStatusProps): ReactElement {
  // A phone header shares one line between the chat's name and its controls, so the
  // two everyday states give their words back to the title. A state that needs the
  // user — failed, paused, disconnected — keeps its label.
  const status = <AgentSessionStatusBadge busy={isBusy} label={label} iconOnly={compact && (isBusy || isFinished)} />;
  return (
    <>
      <ExternalOriginBadge origin={origin} ringed />
      {stats ? (
        <Tooltip>
          <TooltipTrigger asChild>{status}</TooltipTrigger>
          <TooltipContent>
            <div className="flex flex-col gap-0.5 text-xs">
              <span>{stats.totalLabel ? `Generation: ${stats.totalLabel}` : `Generation: ${label}`}</span>
              <span className="text-muted-foreground">
                {stats.toolCount} tools · {stats.fileCount} files
              </span>
            </div>
          </TooltipContent>
        </Tooltip>
      ) : (
        status
      )}
    </>
  );
}
