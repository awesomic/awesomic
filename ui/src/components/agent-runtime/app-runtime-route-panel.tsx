import type { ReactElement } from "react";
import type { AgentDevServerStatus } from "../../api/agent-dev-server";
import { shouldRenderAppRuntimePanel } from "../../lib/app-runtime-access";
import { SessionDevServerPanel } from "./SessionDevServerPanel";

interface AppRuntimeRoutePanelProps {
  mode: string;
  enabled: boolean;
  hasExistingRuntime: boolean | null;
  sessionId: string | null;
  onStatusChange?: (status: AgentDevServerStatus) => void;
  onStatusUnavailable?: () => void;
  sessionSandboxComputeSpendUsd?: number | null;
}

/** The sole mount gate for App lifecycle controls on direct routes. */
export function AppRuntimeRoutePanel({
  mode,
  enabled,
  hasExistingRuntime,
  sessionId,
  onStatusChange,
  onStatusUnavailable,
  sessionSandboxComputeSpendUsd,
}: AppRuntimeRoutePanelProps): ReactElement | null {
  if (!shouldRenderAppRuntimePanel(mode, enabled, hasExistingRuntime)) return null;
  return (
    <SessionDevServerPanel
      sessionId={sessionId}
      {...(onStatusChange === undefined ? {} : { onStatusChange })}
      {...(onStatusUnavailable === undefined ? {} : { onStatusUnavailable })}
      {...(sessionSandboxComputeSpendUsd === undefined ? {} : { sessionSandboxComputeSpendUsd })}
    />
  );
}
