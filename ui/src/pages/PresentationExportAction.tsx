import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError } from "@/api/client";
import { type DownloadAgentSessionPresentationArgs, downloadAgentSessionPresentation } from "@/api/exports";

type PresentationExportState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "success"; filename: string; sizeBytes: number }
  | { kind: "permission" }
  | { kind: "unavailable" }
  | { kind: "retry" };

export interface PresentationExportActionProps {
  sessionId: string | null;
  bundleRoot: string;
  activeBundleRoot: string;
  orderedPaths: readonly string[];
  sourceKey: string;
  fallbackFilename: string;
  generating: boolean;
  reorderSaving: boolean;
  viewingHistory: boolean;
  viewingArchivedSession: boolean;
  onAccessLoss: (error: unknown) => boolean;
  download?: (args: DownloadAgentSessionPresentationArgs) => Promise<{ filename: string; sizeBytes: number }>;
}

function exportLabel(state: PresentationExportState): string {
  if (state.kind === "loading") return "Generating PowerPoint";
  if (state.kind === "success") return `Downloaded ${state.filename} (${state.sizeBytes} bytes)`;
  if (state.kind === "permission") return "PowerPoint download unavailable: permission required";
  if (state.kind === "unavailable") return "PowerPoint download unavailable until the presentation changes";
  if (state.kind === "retry") return "Retry PowerPoint download";
  return "Download PowerPoint";
}

interface PresentationExport {
  available: boolean;
  state: PresentationExportState;
  label: string;
  disabled: boolean;
  run: () => Promise<void>;
}

/** State machine for exporting the exact persisted V2 slide bundle shown in preview as PowerPoint. */
export function usePresentationExport(props: PresentationExportActionProps): PresentationExport {
  const [state, setState] = useState<PresentationExportState>({ kind: "idle" });
  const loadingRef = useRef(false);
  const requestRef = useRef<{ id: number; controller: AbortController } | null>(null);
  const requestIdRef = useRef(0);
  const download = props.download ?? downloadAgentSessionPresentation;

  // biome-ignore lint/correctness/useExhaustiveDependencies: sourceKey is the intentional persisted-source reset trigger
  useEffect(() => {
    requestIdRef.current += 1;
    requestRef.current?.controller.abort();
    requestRef.current = null;
    loadingRef.current = false;
    setState({ kind: "idle" });
    return () => {
      requestIdRef.current += 1;
      requestRef.current?.controller.abort();
      requestRef.current = null;
      loadingRef.current = false;
    };
  }, [props.sourceKey]);

  const available =
    Boolean(props.sessionId) && props.orderedPaths.length > 0 && props.bundleRoot === props.activeBundleRoot;
  const externallyDisabled =
    props.generating || props.reorderSaving || props.viewingHistory || props.viewingArchivedSession;
  const terminallyDisabled = state.kind === "permission" || state.kind === "unavailable";
  const disabled = !available || externallyDisabled || terminallyDisabled || state.kind === "loading";
  const label = exportLabel(state);

  const run = async () => {
    if (disabled || loadingRef.current || !props.sessionId) return;
    const controller = new AbortController();
    const requestId = ++requestIdRef.current;
    requestRef.current = { id: requestId, controller };
    loadingRef.current = true;
    setState({ kind: "loading" });
    try {
      const result = await download({
        sessionId: props.sessionId,
        bundleRoot: props.bundleRoot,
        fallbackFilename: props.fallbackFilename,
        signal: controller.signal,
      });
      if (controller.signal.aborted || requestIdRef.current !== requestId) return;
      setState({ kind: "success", ...result });
      try {
        toast.success?.(`Downloaded ${result.filename}`);
      } catch {
        // A non-essential notification must not turn a completed download into a retry state.
      }
    } catch (error) {
      if (controller.signal.aborted || requestIdRef.current !== requestId) return;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        props.onAccessLoss(error);
        setState({ kind: "permission" });
      } else if (error instanceof ApiError && [400, 404, 422].includes(error.status)) {
        setState({ kind: "unavailable" });
      } else {
        setState({ kind: "retry" });
      }
    } finally {
      if (requestIdRef.current === requestId) {
        requestRef.current = null;
        loadingRef.current = false;
      }
    }
  };

  return { available, state, label, disabled, run };
}
