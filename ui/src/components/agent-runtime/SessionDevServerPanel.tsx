import { Check, Copy, ExternalLink, Eye, Pencil, Play, RefreshCw, Server, Square, Terminal, X } from "lucide-react";
import { type FormEvent, type ReactElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  type AgentDevServerStatus,
  getAgentDevServerStatus,
  startAgentDevServer,
  stopAgentDevServer,
  updateAgentDevServerConfig,
} from "@/api/agent-dev-server";
import { ApiError } from "@/api/client";
import { copyWithToast } from "@/components/shared/copy-toast";
import { Badge, Button, Input, Skeleton, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import {
  getDefaultDevServerPreviewUrl,
  PREVIEW_IFRAME_SANDBOX,
  resolveDevServerPreviewUrl,
} from "@/lib/dev-server-preview-url";
import { isRawVercelRoute, resolveServerAppPublicLink } from "@/lib/runtime-server-app";
import { useAgentSession } from "@/providers/AgentSessionProvider";
import { devServerRestartRequired, runtimeLogLineKey } from "../../lib/agent-dev-server-display";
import { appRuntimePresentationState, shouldRefetchAppRuntimeStatus } from "../../lib/app-runtime-state";
import { KEEP_FRAME_RUNNING_ATTR } from "../tabs/hidden-tab-frames";
import { AppRuntimeBilling } from "./AppRuntimeBilling";

const RUNNING_POLL_MS = 2_000;
const LIFECYCLE_RECONCILIATION_WAIT_MS = 8_000;
const LIFECYCLE_RECONCILIATION_POLL_MS = 250;

type DevServerBusyAction = "start" | "stop" | "restart" | null;
type PendingStatusRead = { sessionId: string; request: Promise<AgentDevServerStatus> };

function runtimeLifecycleKey(status: AgentDevServerStatus): string {
  return JSON.stringify([status.state, status.devServerProcessId, status.startedAt]);
}

export function SessionDevServerPanel({
  sessionId,
  sessionSandboxComputeSpendUsd = null,
  onStatusChange,
  onStatusUnavailable,
}: {
  sessionId: string | null;
  sessionSandboxComputeSpendUsd?: number | null;
  onStatusChange?: (status: AgentDevServerStatus) => void;
  onStatusUnavailable?: () => void;
}): ReactElement {
  const { liveStatusRevision } = useAgentSession();
  const [status, setStatus] = useState<AgentDevServerStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyAction, setBusyAction] = useState<DevServerBusyAction>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewDraft, setPreviewDraft] = useState("");
  const [activePreviewInput, setActivePreviewInput] = useState("");
  const [previewError, setPreviewError] = useState<string | null>(null);
  const refreshedScopeRef = useRef<string | null>(null);
  const refreshRevisionRef = useRef(0);
  const actionRevisionRef = useRef(0);
  const activeActionRef = useRef<{ sessionId: string; revision: number } | null>(null);
  const pendingStatusReadsRef = useRef(new Set<PendingStatusRead>());
  const currentSessionIdRef = useRef(sessionId);
  const lifecycleAuthorityRef = useRef<{ sessionId: string | null; key: string | null; epoch: number }>({
    sessionId,
    key: null,
    epoch: 0,
  });
  const presentedSessionIdRef = useRef(sessionId);
  const sessionPresentationChanged = presentedSessionIdRef.current !== sessionId;
  currentSessionIdRef.current = sessionId;
  if (lifecycleAuthorityRef.current.sessionId !== sessionId) {
    lifecycleAuthorityRef.current = {
      sessionId,
      key: null,
      epoch: lifecycleAuthorityRef.current.epoch + 1,
    };
  }
  const browserHostname = typeof window === "undefined" ? null : window.location.hostname;
  // Public domain (free subdomain / custom domain) while the app runs: shown as
  // the app's address and used for "Open". The iframe stays on the token
  // gateway URL — the public domain refuses framing (frame-ancestors 'none').
  // A disposable branded URL is actionable only for its current live
  // generation. Established non-Vercel public URLs keep their previous path.
  // The protected preview URL remains available to the View iframe independently.
  const publicLink = resolveServerAppPublicLink(status);
  const publicUrl = publicLink.url;
  const safeStatusUrl = status?.url && !isRawVercelRoute(status.url) ? status.url : null;

  const revokeIfCurrent = useCallback(
    (requestedSessionId: string) => {
      if (currentSessionIdRef.current !== requestedSessionId) return;
      const authority = lifecycleAuthorityRef.current;
      lifecycleAuthorityRef.current = {
        sessionId: requestedSessionId,
        key: null,
        epoch: authority.epoch + 1,
      };
      onStatusUnavailable?.();
    },
    [onStatusUnavailable],
  );

  const publishStatus = useCallback(
    (requestedSessionId: string, nextStatus: AgentDevServerStatus): boolean => {
      if (currentSessionIdRef.current !== requestedSessionId) return false;
      if (nextStatus.sessionId !== requestedSessionId) return false;
      const authority = lifecycleAuthorityRef.current;
      const nextKey = runtimeLifecycleKey(nextStatus);
      if (authority.sessionId !== requestedSessionId || authority.key !== nextKey) {
        lifecycleAuthorityRef.current = {
          sessionId: requestedSessionId,
          key: nextKey,
          epoch: authority.epoch + 1,
        };
      }
      setStatus(nextStatus);
      onStatusChange?.(nextStatus);
      return true;
    },
    [onStatusChange],
  );

  const saveConfig = useCallback(
    async (requestedSessionId: string, patch: { devCommand?: string; installCommand?: string | null }) => {
      if (currentSessionIdRef.current !== requestedSessionId) return false;
      const requestedLifecycleEpoch = lifecycleAuthorityRef.current.epoch;
      try {
        const nextStatus = await updateAgentDevServerConfig(requestedSessionId, patch);
        if (lifecycleAuthorityRef.current.epoch !== requestedLifecycleEpoch) return false;
        const published = publishStatus(requestedSessionId, nextStatus);
        if (!published && currentSessionIdRef.current === requestedSessionId) {
          throw new Error("App runtime status belongs to a different session");
        }
        return published;
      } catch (error) {
        if (currentSessionIdRef.current !== requestedSessionId) return false;
        if (lifecycleAuthorityRef.current.epoch !== requestedLifecycleEpoch) return false;
        revokeIfCurrent(requestedSessionId);
        throw error;
      }
    },
    [publishStatus, revokeIfCurrent],
  );

  const beginRefresh = useCallback(() => {
    refreshRevisionRef.current += 1;
    return refreshRevisionRef.current;
  }, []);

  const isCurrentRefresh = useCallback((requestedSessionId: string, revision: number) => {
    return currentSessionIdRef.current === requestedSessionId && refreshRevisionRef.current === revision;
  }, []);

  const beginAction = useCallback((requestedSessionId: string) => {
    // A refresh that began before the action cannot describe its progress.
    // Later SSE-invalidated refreshes are allowed to update presentation while
    // the action request remains the sole owner of the busy controls.
    refreshRevisionRef.current += 1;
    actionRevisionRef.current += 1;
    const revision = actionRevisionRef.current;
    activeActionRef.current = { sessionId: requestedSessionId, revision };
    return revision;
  }, []);

  const isCurrentAction = useCallback((requestedSessionId: string, revision: number) => {
    const activeAction = activeActionRef.current;
    return (
      currentSessionIdRef.current === requestedSessionId &&
      actionRevisionRef.current === revision &&
      activeAction?.sessionId === requestedSessionId &&
      activeAction.revision === revision
    );
  }, []);

  const isLatestActionRevision = useCallback((requestedSessionId: string, revision: number) => {
    return currentSessionIdRef.current === requestedSessionId && actionRevisionRef.current === revision;
  }, []);

  const finishAction = useCallback(
    (requestedSessionId: string, revision: number): boolean => {
      if (!isCurrentAction(requestedSessionId, revision)) return false;
      activeActionRef.current = null;
      // A passive poll started while the action was in flight is stale once the
      // action's authoritative response lands.
      refreshRevisionRef.current += 1;
      setBusyAction(null);
      return true;
    },
    [isCurrentAction],
  );

  const readStatus = useCallback(async (requestedSessionId: string): Promise<AgentDevServerStatus> => {
    const request = getAgentDevServerStatus(requestedSessionId);
    const pending = { sessionId: requestedSessionId, request };
    pendingStatusReadsRef.current.add(pending);
    try {
      return await request;
    } finally {
      pendingStatusReadsRef.current.delete(pending);
    }
  }, []);

  const settlePendingStatusReads = useCallback(async (requestedSessionId: string): Promise<void> => {
    const requests = [...pendingStatusReadsRef.current]
      .filter((pending) => pending.sessionId === requestedSessionId)
      .map((pending) => pending.request);
    await Promise.allSettled(requests);
  }, []);

  const refresh = useCallback(
    async (options?: { quiet?: boolean; preserveError?: boolean; retryTransportErrors?: boolean }) => {
      if (!sessionId) {
        beginRefresh();
        setStatus(null);
        setError(null);
        return null;
      }
      // A lifecycle action waits for any status read that already owns the
      // task lock, then becomes the sole request producer for this panel.
      // Do not let a new poll/SSE read race ahead of Start/Stop/Restart.
      if (activeActionRef.current?.sessionId === sessionId) return null;
      const revision = beginRefresh();
      if (!options?.quiet) setLoading(true);
      const reconciliationDeadline = Date.now() + LIFECYCLE_RECONCILIATION_WAIT_MS;
      try {
        while (true) {
          try {
            const nextStatus = await readStatus(sessionId);
            if (!isCurrentRefresh(sessionId, revision)) return null;
            if (!publishStatus(sessionId, nextStatus)) revokeIfCurrent(sessionId);
            if (!options?.preserveError) setError(null);
            return nextStatus;
          } catch (err) {
            if (!isCurrentRefresh(sessionId, revision)) return null;
            // Start/Stop owns the task lock while its mutation is settling. A
            // passive SSE/poll read can receive the intentional busy response;
            // it is not evidence that the current app route became unavailable.
            // Preserve the last authoritative status until the action response
            // publishes its replacement lifecycle.
            if (err instanceof ApiError && err.status === 409) {
              return null;
            }
            // A lifecycle mutation can finish after its browser transport is lost.
            // Vercel status intentionally answers busy while that mutation owns the
            // task lock, so retry only this read-only reconciliation until the
            // producer settles; never replay Start/Stop.
            if (options?.retryTransportErrors && Date.now() < reconciliationDeadline) {
              await new Promise<void>((resolve) => window.setTimeout(resolve, LIFECYCLE_RECONCILIATION_POLL_MS));
              continue;
            }
            const message = err instanceof Error ? err.message : "Failed to load app server status";
            setError(message);
            revokeIfCurrent(sessionId);
            if (!options?.quiet) toast.error(message);
            return null;
          }
        }
      } finally {
        if (!options?.quiet && isCurrentRefresh(sessionId, revision)) setLoading(false);
      }
    },
    [beginRefresh, isCurrentRefresh, publishStatus, readStatus, revokeIfCurrent, sessionId],
  );

  useEffect(() => {
    if (!sessionId) {
      refreshedScopeRef.current = null;
      return;
    }
    const scope = shouldRefetchAppRuntimeStatus(refreshedScopeRef.current, sessionId, liveStatusRevision);
    if (!scope) return;
    refreshedScopeRef.current = scope;
    // A session switch must never retain the prior chat's controls while its
    // status loads. The initial request for the new scope owns loading UI even
    // after the task has begun emitting lifecycle revisions.
    void refresh({ quiet: liveStatusRevision > 0 && !sessionPresentationChanged });
  }, [liveStatusRevision, refresh, sessionId, sessionPresentationChanged]);

  useEffect(() => {
    if (!sessionId || status?.state !== "running") return;
    const timer = window.setInterval(() => void refresh({ quiet: true }), RUNNING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh, sessionId, status?.state]);

  useEffect(() => {
    // A late action from the previous chat is ignored by its request revision.
    // Clear every prior-session presentation value before the new status arrives.
    if (presentedSessionIdRef.current === sessionId) return;
    presentedSessionIdRef.current = sessionId;
    activeActionRef.current = null;
    setStatus(null);
    setError(null);
    setPreviewDraft("");
    setActivePreviewInput("");
    setPreviewError(null);
    setBusyAction(null);
    setLoading(Boolean(sessionId));
  }, [sessionId]);

  useEffect(() => {
    const nextUrl = safeStatusUrl ? getDefaultDevServerPreviewUrl(safeStatusUrl, { browserHostname, publicUrl }) : "";
    setPreviewDraft(nextUrl);
    setActivePreviewInput(nextUrl);
    setPreviewError(null);
  }, [browserHostname, publicUrl, safeStatusUrl]);

  const start = useCallback(async () => {
    if (!sessionId) return;
    const revision = beginAction(sessionId);
    let actionFailureMessage: string | null = null;
    setLoading(false);
    setBusyAction("start");
    try {
      await settlePendingStatusReads(sessionId);
      if (!isCurrentAction(sessionId, revision)) return;
      const result = await startAgentDevServer(sessionId);
      if (!isCurrentAction(sessionId, revision)) return;
      // A failed install/setup/app phase still returns the retained status —
      // its logs (the failure output) must land in the log pane, not vanish
      // behind a bare error banner.
      if (!publishStatus(sessionId, result.devServer)) revokeIfCurrent(sessionId);
      if (result.startFailed) {
        const message = result.error ?? "App failed to start";
        setError(message);
        toast.error(message);
      } else {
        setError(null);
      }
    } catch (err) {
      if (!isCurrentAction(sessionId, revision)) return;
      const message = err instanceof Error ? err.message : "Failed to start app server";
      setError(message);
      // The worker may still retain phase logs from the aborted start.
      actionFailureMessage = message;
    } finally {
      if (finishAction(sessionId, revision) && actionFailureMessage) {
        const message = actionFailureMessage;
        void refresh({ quiet: true, preserveError: true, retryTransportErrors: true }).then((nextStatus) => {
          if (currentSessionIdRef.current !== sessionId || !isLatestActionRevision(sessionId, revision)) return;
          if (nextStatus?.state === "running") {
            setError(null);
          } else {
            toast.error(message);
          }
        });
      }
    }
  }, [
    beginAction,
    finishAction,
    isCurrentAction,
    isLatestActionRevision,
    publishStatus,
    refresh,
    revokeIfCurrent,
    sessionId,
    settlePendingStatusReads,
  ]);

  const stop = useCallback(async () => {
    if (!sessionId) return;
    const revision = beginAction(sessionId);
    let actionFailureMessage: string | null = null;
    setLoading(false);
    setBusyAction("stop");
    try {
      await settlePendingStatusReads(sessionId);
      if (!isCurrentAction(sessionId, revision)) return;
      const nextStatus = await stopAgentDevServer(sessionId);
      if (!isCurrentAction(sessionId, revision)) return;
      if (!publishStatus(sessionId, nextStatus)) revokeIfCurrent(sessionId);
      setError(null);
    } catch (err) {
      if (!isCurrentAction(sessionId, revision)) return;
      const message = err instanceof Error ? err.message : "Failed to stop app server";
      setError(message);
      // The worker may have applied Stop even when its browser response was
      // lost. Reconcile the authoritative state before revoking the App route.
      actionFailureMessage = message;
    } finally {
      if (finishAction(sessionId, revision) && actionFailureMessage) {
        const message = actionFailureMessage;
        void refresh({ quiet: true, preserveError: true, retryTransportErrors: true }).then((nextStatus) => {
          if (currentSessionIdRef.current !== sessionId || !isLatestActionRevision(sessionId, revision)) return;
          if (nextStatus && nextStatus.state !== "running") {
            setError(null);
          } else {
            toast.error(message);
          }
        });
      }
    }
  }, [
    beginAction,
    finishAction,
    isCurrentAction,
    isLatestActionRevision,
    publishStatus,
    refresh,
    revokeIfCurrent,
    sessionId,
    settlePendingStatusReads,
  ]);

  const restart = useCallback(async () => {
    if (!sessionId) return;
    const priorLifecycleKey = lifecycleAuthorityRef.current.key;
    const revision = beginAction(sessionId);
    let actionFailureMessage: string | null = null;
    setLoading(false);
    setBusyAction("restart");
    try {
      await settlePendingStatusReads(sessionId);
      if (!isCurrentAction(sessionId, revision)) return;
      await stopAgentDevServer(sessionId);
      if (!isCurrentAction(sessionId, revision)) return;
      const result = await startAgentDevServer(sessionId);
      if (!isCurrentAction(sessionId, revision)) return;
      if (!publishStatus(sessionId, result.devServer)) revokeIfCurrent(sessionId);
      if (result.startFailed) {
        const message = result.error ?? "App failed to restart";
        setError(message);
        toast.error(message);
      } else {
        setError(null);
      }
    } catch (err) {
      if (!isCurrentAction(sessionId, revision)) return;
      const message = err instanceof Error ? err.message : "Failed to restart app server";
      setError(message);
      // The stop may have landed and the replacement start may still be
      // finishing on the worker — re-read the true runtime state instead of
      // keeping the pre-restart snapshot (mirrors the start failure path).
      actionFailureMessage = message;
    } finally {
      if (finishAction(sessionId, revision) && actionFailureMessage) {
        const message = actionFailureMessage;
        void refresh({ quiet: true, preserveError: true, retryTransportErrors: true }).then((nextStatus) => {
          if (currentSessionIdRef.current !== sessionId || !isLatestActionRevision(sessionId, revision)) return;
          const replaced = nextStatus?.state === "running" && runtimeLifecycleKey(nextStatus) !== priorLifecycleKey;
          if (replaced) {
            setError(null);
          } else {
            toast.error(message);
          }
        });
      }
    }
  }, [
    beginAction,
    finishAction,
    isCurrentAction,
    isLatestActionRevision,
    publishStatus,
    refresh,
    revokeIfCurrent,
    sessionId,
    settlePendingStatusReads,
  ]);

  const logs = useMemo(() => status?.logs.slice(-80) ?? [], [status?.logs]);
  const isRunning = status?.state === "running";
  const presentationState = appRuntimePresentationState(status, loading, Boolean(error));
  const previewResult = useMemo(
    () =>
      safeStatusUrl
        ? resolveDevServerPreviewUrl(safeStatusUrl, activePreviewInput, { browserHostname, publicUrl })
        : null,
    [activePreviewInput, browserHostname, publicUrl, safeStatusUrl],
  );
  const previewUrl = previewResult?.url ?? safeStatusUrl;
  const openUrl = publicUrl ?? (!publicLink.isDisposable ? previewUrl : null);
  const copyPublicUrl = useCallback(async () => {
    if (!publicLink.canCopy || !publicUrl) return;
    await copyWithToast(publicUrl, "Public link copied");
  }, [publicLink.canCopy, publicUrl]);

  const applyPreviewUrl = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!safeStatusUrl) return;
      const nextPreview = resolveDevServerPreviewUrl(safeStatusUrl, previewDraft, { browserHostname, publicUrl });
      setPreviewError(nextPreview.error);
      if (!nextPreview.error) setActivePreviewInput(previewDraft.trim());
    },
    [browserHostname, previewDraft, publicUrl, safeStatusUrl],
  );

  if (!sessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted-foreground">
        <Server className="size-6 text-muted-foreground" aria-hidden />
        <div className="font-medium text-foreground">No app session</div>
        <div className="max-w-sm text-sm">
          Send a message first, then Studio can start the app inside that workspace.
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex shrink-0 flex-wrap items-start justify-between gap-3 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Server className="size-4 text-muted-foreground" aria-hidden />
            <h2 className="truncate text-sm font-semibold text-foreground">App runtime</h2>
            <RuntimeBadge state={presentationState} />
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {status ? (
              <>
                <span className="truncate font-mono">{publicUrl ?? safeStatusUrl ?? "Preview unavailable"}</span>
                <span className="text-muted-foreground">/</span>
                <DevServerCommandEditor
                  sessionId={sessionId}
                  status={status}
                  disabled={busyAction !== null}
                  onSaveConfig={saveConfig}
                />
              </>
            ) : (
              <span>{error ?? "Loading runtime settings"}</span>
            )}
          </div>
          {status && (
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span>install</span>
              <DevServerInstallCommandEditor
                sessionId={sessionId}
                status={status}
                disabled={busyAction !== null}
                onSaveConfig={saveConfig}
              />
            </div>
          )}
          {(sessionSandboxComputeSpendUsd !== null || status?.snapshotStorageMonthlyUsd !== undefined) && (
            <div className="mt-2">
              <AppRuntimeBilling
                sessionSandboxComputeSpendUsd={sessionSandboxComputeSpendUsd}
                snapshotStorageMonthlyUsd={status?.snapshotStorageMonthlyUsd}
              />
            </div>
          )}
          {safeStatusUrl && (
            <form className="mt-2 flex max-w-2xl flex-wrap items-center gap-2" onSubmit={applyPreviewUrl}>
              <Input
                value={previewDraft}
                onChange={(event) => {
                  setPreviewDraft(event.target.value);
                  setPreviewError(null);
                }}
                placeholder="/login"
                aria-label="Preview path or URL"
                className="h-8 min-w-48 flex-1 font-mono text-xs"
                spellCheck={false}
              />
              <Button type="submit" variant="secondary" size="sm" disabled={busyAction !== null}>
                <Eye className="size-3.5" />
                View
              </Button>
              {previewError && <span className="text-xs text-destructive">{previewError}</span>}
            </form>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => void refresh()}
                disabled={loading || busyAction !== null}
                aria-label="Refresh app runtime"
              >
                <RefreshCw className={loading ? "size-4 animate-spin" : "size-4"} />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Refresh</TooltipContent>
          </Tooltip>
          {openUrl && (
            <Button asChild variant="secondary" size="sm" className="min-h-11">
              <a href={openUrl} target="_blank" rel="noreferrer">
                <ExternalLink className="size-3.5" />
                Open
              </a>
            </Button>
          )}
          {publicLink.canCopy && publicUrl && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="min-h-11"
              onClick={() => void copyPublicUrl()}
            >
              <Copy className="size-3.5" />
              Copy
            </Button>
          )}
          {busyAction ? (
            <Button type="button" variant="secondary" size="sm" disabled>
              <RefreshCw className="size-3.5 animate-spin" />
              {busyAction === "start" ? "Starting…" : busyAction === "stop" ? "Stopping…" : "Restarting…"}
            </Button>
          ) : isRunning ? (
            <>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void restart()}
                disabled={busyAction !== null}
              >
                <RefreshCw className="size-3.5" />
                Restart
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void stop()}
                disabled={busyAction !== null}
              >
                <Square className="size-3.5" />
                Stop
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" onClick={() => void start()} disabled={busyAction !== null || !status}>
              <Play className="size-3.5" />
              Start
            </Button>
          )}
        </div>
      </header>

      {error && <div className="shrink-0 border-b border-border px-4 py-2 text-sm text-destructive">{error}</div>}

      {publicLink.canCopy && (
        <div className="shrink-0 border-b border-border px-4 py-2 text-xs leading-5 text-muted-foreground">
          Public while running. Restart or the next Start creates a new link and retires this one.
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <section className="min-h-0 flex-1">
          {loading && !status ? (
            <div className="flex h-full flex-col gap-3 p-4">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="min-h-0 flex-1" />
            </div>
          ) : isRunning && previewUrl ? (
            <iframe
              key={previewUrl}
              title="App preview"
              src={previewUrl}
              className="h-full min-h-full w-full bg-background"
              sandbox={PREVIEW_IFRAME_SANDBOX}
              // A running app keeps its own route and form state, which its `src` cannot bring back: never unload it while hidden.
              {...{ [KEEP_FRAME_RUNNING_ATTR]: "" }}
            />
          ) : (
            <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground">
              <Server className="size-7" aria-hidden />
              <div className="font-medium text-foreground">{emptyStateTitle(presentationState)}</div>
              <div className="max-w-md text-sm">
                {presentationState === "unavailable"
                  ? (error ?? "The app runtime cannot be reached right now.")
                  : "Start the runtime to preview frontend routes and backend endpoints from the same workspace."}
              </div>
            </div>
          )}
        </section>

        <aside className="flex h-64 shrink-0 flex-col border-t border-border lg:h-auto lg:w-80 lg:border-t-0 lg:border-l">
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-xs font-medium text-muted-foreground">
            <Terminal className="size-3.5" aria-hidden />
            Runtime log
          </div>
          <div className="min-h-0 flex-1 overflow-auto bg-muted/30 p-3 font-mono text-xs leading-relaxed">
            {logs.length > 0 ? (
              logs.map((line, index) => (
                <div key={runtimeLogLineKey(line, index)} className="flex gap-2">
                  <span className="w-16 shrink-0 text-muted-foreground">{line.stream}</span>
                  <span
                    className={
                      line.stream === "stderr" ? "break-words text-destructive" : "break-words text-foreground"
                    }
                  >
                    {line.text}
                  </span>
                </div>
              ))
            ) : (
              <div className="text-muted-foreground">No logs yet.</div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

interface DevServerEditorProps {
  sessionId: string;
  status: AgentDevServerStatus;
  disabled: boolean;
  onSaveConfig: (sessionId: string, patch: { devCommand?: string; installCommand?: string | null }) => Promise<boolean>;
}

function DevServerCommandEditor({ sessionId, status, disabled, onSaveConfig }: DevServerEditorProps): ReactElement {
  const restartRequired = devServerRestartRequired({
    state: status.state,
    command: status.command,
    configuredCommand: status.config.devCommand,
    installCommand: status.installCommand,
    configuredInstallCommand: status.config.installCommand,
  });
  return (
    <InlineCommandEditor
      label="run command"
      inputLabel="Run command"
      value={status.config.devCommand}
      disabled={disabled}
      badge={restartRequired ? <Badge variant="outline">restart to apply</Badge> : null}
      onSave={async (draft) => {
        if (!draft) throw new Error("Run command must not be empty");
        return onSaveConfig(sessionId, { devCommand: draft });
      }}
    />
  );
}

function DevServerInstallCommandEditor({
  sessionId,
  status,
  disabled,
  onSaveConfig,
}: DevServerEditorProps): ReactElement {
  return (
    <InlineCommandEditor
      label="install command"
      inputLabel="Install command"
      value={status.config.installCommand}
      emptyDisplay="no install step"
      disabled={disabled}
      badge={null}
      onSave={async (draft) => {
        // Clearing the field is not a disable affordance — an empty submit is
        // almost always a user retyping, so reject it instead of silently
        // turning the install step off.
        if (!draft) throw new Error("Install command must not be empty");
        // Always carry the current run command so an older worker (which
        // requires dev_command) still accepts the request.
        return onSaveConfig(sessionId, {
          devCommand: status.config.devCommand,
          installCommand: draft,
        });
      }}
    />
  );
}

function InlineCommandEditor({
  label,
  inputLabel,
  value,
  emptyDisplay,
  disabled,
  badge,
  onSave,
}: {
  /** Lowercase phrasing for buttons and error toasts ("run command"). */
  label: string;
  /** Sentence-case input aria-label ("Run command") — pinned by e2e selectors. */
  inputLabel: string;
  value: string | null;
  emptyDisplay?: string;
  disabled: boolean;
  badge: ReactElement | null;
  onSave: (draft: string) => Promise<boolean>;
}): ReactElement {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const save = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setSaving(true);
      try {
        const saved = await onSave(draft.trim());
        if (!saved) return;
        setEditing(false);
        toast.success(`${inputLabel} updated`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : `Failed to update ${label}`);
      } finally {
        setSaving(false);
      }
    },
    [draft, inputLabel, label, onSave],
  );

  if (editing) {
    return (
      <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={save}>
        <Input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          aria-label={inputLabel}
          className="h-7 min-w-48 flex-1 font-mono text-xs"
          spellCheck={false}
          autoFocus
          disabled={saving}
        />
        <Button type="submit" variant="ghost" size="icon-sm" disabled={saving} aria-label={`Save ${label}`}>
          <Check className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          disabled={saving}
          onClick={() => setEditing(false)}
          aria-label={`Cancel ${label} edit`}
        >
          <X className="size-3.5" />
        </Button>
      </form>
    );
  }

  return (
    <>
      <span className="truncate font-mono">{value ?? emptyDisplay}</span>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            onClick={() => {
              setDraft(value ?? "");
              setEditing(true);
            }}
            aria-label={`Edit ${label}`}
          >
            <Pencil className="size-3.5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent>Edit {label}</TooltipContent>
      </Tooltip>
      {badge}
    </>
  );
}

function RuntimeBadge({ state }: { state: ReturnType<typeof appRuntimePresentationState> }): ReactElement {
  if (state === "running") return <Badge variant="success">running</Badge>;
  if (state === "setting_up" || state === "detecting") {
    return <Badge variant="outline">{state.replaceAll("_", " ")}</Badge>;
  }
  if (state === "failed") {
    return (
      <Badge variant="ghost" className="border border-border bg-muted text-muted-foreground">
        failed
      </Badge>
    );
  }
  if (state === "unavailable") return <Badge variant="destructive">unavailable</Badge>;
  return (
    <Badge variant="ghost" className="border border-border bg-muted text-muted-foreground">
      stopped
    </Badge>
  );
}

function emptyStateTitle(state: ReturnType<typeof appRuntimePresentationState>): string {
  if (state === "detecting") return "Checking app runtime";
  if (state === "unavailable") return "App runtime unavailable";
  if (state === "setting_up") return "Setting up app runtime";
  if (state === "failed") return "App server failed";
  if (state === "running") return "App preview is loading";
  return "App server stopped";
}
