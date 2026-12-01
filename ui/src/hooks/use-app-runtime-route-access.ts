import { useCallback, useEffect, useState } from "react";
import { type AgentDevServerStatus, getAgentDevServerStatus } from "../api/agent-dev-server";
import { hasTurnStartedAppRuntime } from "../lib/app-runtime-access";

interface ExistingRuntimeObservation {
  sessionId: string;
  exists: boolean;
}

/**
 * Admits a flag-hidden App route only from the current session's authoritative
 * dev-server status. `null` means the exact-session check is still pending;
 * request failures deny access rather than exposing lifecycle mutations.
 */
interface AppRuntimeRouteAccessInput {
  mode: string;
  enabled: boolean;
  sessionId: string | null;
  sessionDiscoveryResolved: boolean;
}

interface AppRuntimeRouteAccess {
  hasExistingRuntime: boolean | null;
  observeStatus: (status: AgentDevServerStatus) => void;
  revokeAccess: () => void;
}

export function useAppRuntimeRouteAccess({
  mode,
  enabled,
  sessionId,
  sessionDiscoveryResolved,
}: AppRuntimeRouteAccessInput): AppRuntimeRouteAccess {
  const [observation, setObservation] = useState<ExistingRuntimeObservation | null>(null);

  useEffect(() => {
    if (mode !== "app" || enabled || !sessionId) {
      setObservation(null);
      return;
    }
    setObservation(null);
    let cancelled = false;
    void getAgentDevServerStatus(sessionId)
      .then((status) => {
        if (!cancelled) {
          setObservation({ sessionId, exists: status.sessionId === sessionId && hasTurnStartedAppRuntime(status) });
        }
      })
      .catch(() => {
        if (!cancelled) setObservation({ sessionId, exists: false });
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, mode, sessionId]);

  const observeStatus = useCallback(
    (status: AgentDevServerStatus) => {
      if (!sessionId || status.sessionId !== sessionId) return;
      setObservation({ sessionId, exists: hasTurnStartedAppRuntime(status) });
    },
    [sessionId],
  );
  const revokeAccess = useCallback(() => {
    if (sessionId) setObservation({ sessionId, exists: false });
  }, [sessionId]);

  const hasExistingRuntime = enabled
    ? true
    : !sessionId
      ? sessionDiscoveryResolved
        ? false
        : null
      : observation?.sessionId === sessionId
        ? observation.exists
        : null;
  return { hasExistingRuntime, observeStatus, revokeAccess };
}
