import { Loader2 } from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { ApiError } from "@/api/client";
import {
  createVideoProject,
  exportProject,
  generateNode,
  getJob,
  getVideoProject,
  imageStreamUpload,
  imageUploadComplete,
  imageUploadInit,
  isExportAlreadyInFlightError,
  isJobAlreadyInFlightError,
  updateVideoProject,
  type VideoAspectRatio,
  type VideoAsset,
  type VideoNodeType,
  type VideoProject,
  videoAssetUrl,
} from "@/api/video-studio";
import { ExclamationTriangleIcon, VideoGenerationIcon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  hasIncomingHandle,
  imageGenerationRunBlocker,
  videoGenerationRunBlocker,
} from "@/components/video-studio/nodes/mode-from-inputs";
import { takesByScene } from "@/components/video-studio/scene-versions";
import { VideoPlayer } from "@/components/video-studio/VideoPlayer";
import { VideoProductionPanel } from "@/components/video-studio/VideoProductionPanel";
import { VideoQualityReportPanel } from "@/components/video-studio/VideoQualityReport";
import { VideoStudioAgentCanvasLauncher } from "@/components/video-studio/VideoStudioAgentCanvasLauncher";
import { VideoStudioAgentStoryboard } from "@/components/video-studio/VideoStudioAgentStoryboard";
import { VideoStudioCanvas } from "@/components/video-studio/VideoStudioCanvas";
import { VideoStudioHeader } from "@/components/video-studio/VideoStudioHeader";
import { VideoStudioInspector } from "@/components/video-studio/VideoStudioInspector";
import { VideoStudioMobileView } from "@/components/video-studio/VideoStudioMobileView";
import { VideoStudioSetup } from "@/components/video-studio/VideoStudioSetup";
import { VideoStudioShortcuts } from "@/components/video-studio/VideoStudioShortcuts";
import {
  finalizeSettings,
  skipDefaults,
  type VideoSetupSettings,
} from "@/components/video-studio/video-studio-setup-utils";
import { useAppUpdateBlocker } from "@/hooks/use-app-update-safety";
import { useBreakpoint } from "@/hooks/use-breakpoint";
import { useLeavePage } from "@/hooks/use-leave-page";
import { getVideoStudioModelOption } from "@/lib/video-models";
import {
  findVideoStudioRunTrigger,
  flushVideoCanvasBeforeNavigation,
  shouldGuardVideoCanvasExit,
} from "@/lib/video-studio-navigation";
import { VideoStudioEventsProvider } from "@/providers/VideoStudioEventsProvider";
import { isInFlightJobStatus, useSaveError, useVideoStudioStore } from "@/stores/video-studio-store";
import {
  derivePlayerClips,
  evaluateExportGate,
  isVideoStudioShortcutInScope,
  resolveInitialVideoStudioSelection,
  setSceneClip,
  shouldUseCompactVideoStudio,
  summarizeExportFlow,
} from "./video-studio-page-utils";

export interface VideoStudioProjectBundle {
  project: VideoProject;
  assets: readonly VideoAsset[];
}

function uploadErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 413) return "That image is too large — try one under 25 MB.";
    if (err.status === 415) return "That file type isn't supported — use PNG, JPEG, or WebP.";
    if (err.status === 401 || err.status === 403) return "You don't have access to upload to this project.";
    if (err.status >= 500) return "Couldn't upload — the server is having a moment. Try again.";
  }
  if (err instanceof Error && err.message.includes("upload_url_untrusted")) {
    return "Couldn't start the upload — refresh and try again.";
  }
  return "Couldn't upload that image — try again.";
}

function generateErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status >= 500) return "Generation didn't start — the server is busy. Try again in a moment.";
    if (err.status === 400) {
      const body = err.body as { message?: string } | null;
      return body?.message ?? "This node isn't ready to run yet — connect a prompt or fix the config.";
    }
    if (err.status === 401 || err.status === 403) return "You don't have access to run this generation.";
  }
  return "Couldn't start that generation — try again.";
}

function generationRunBlockerForState(
  state: ReturnType<typeof useVideoStudioStore.getState>,
  nodeId: string,
): string | null {
  const node = state.nodes.find((n) => n.id === nodeId);
  if (!node) return "Select a generation node to run.";
  const cfg = node.config as Record<string, unknown>;
  const hasSavedPrompt = typeof cfg.prompt === "string" && cfg.prompt.trim().length > 0;

  if (node.nodeType === "image_generation") {
    return imageGenerationRunBlocker({
      hasPrompt: hasIncomingHandle(state.edges, nodeId, "prompt"),
      hasEmbeddedPrompt: hasSavedPrompt,
      hasReference: hasIncomingHandle(state.edges, nodeId, "reference"),
    });
  }

  if (node.nodeType === "video_generation") {
    const model = getVideoStudioModelOption(typeof cfg.model === "string" ? cfg.model : "");
    return videoGenerationRunBlocker(
      {
        hasPrompt: hasIncomingHandle(state.edges, nodeId, "prompt") || hasSavedPrompt,
        hasFirstFrame:
          hasIncomingHandle(state.edges, nodeId, "first_frame") || hasIncomingHandle(state.edges, nodeId, "image"),
        hasLastFrame: hasIncomingHandle(state.edges, nodeId, "last_frame"),
        hasReference: hasIncomingHandle(state.edges, nodeId, "reference"),
      },
      {
        modelLabel: model.label,
        capabilities: model.capabilities,
      },
    );
  }

  return "Select an image or video generation node to run.";
}

function exportErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 400) {
      const body = err.body as { message?: string } | null;
      if (body?.message?.toLowerCase().includes("ffmpeg")) {
        return "Couldn't export — video tooling is missing on the server. Ask an admin to check.";
      }
      return body?.message ?? "Couldn't start the export — add at least one clip to the sequence.";
    }
    if (err.status >= 500) return "Couldn't start the export — try again in a moment.";
  }
  return "Couldn't start the export — try again.";
}

function deleteTakeErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 400) {
      const body = err.body as { message?: string } | null;
      return body?.message ?? "This take can't be deleted right now.";
    }
    if (err.status === 404) return "That take was already removed.";
    if (err.status === 401 || err.status === 403) return "You don't have access to delete this take.";
  }
  return "Couldn't delete that take — try again.";
}

function downloadFileNameFor(title: string): string {
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "video"}.mp4`;
}

/**
 * SSE-fallback poll cadence for an in-flight export job. The stream is the
 * primary rail; `GET /jobs/:jobId` exists as the documented fallback so a
 * dropped completion event can't strand the header on "Exporting final MP4".
 */
const EXPORT_JOB_POLL_FALLBACK_MS = 2_000;

const DEFAULT_PREVIEW_FRACTION = 0.4;
const MIN_CANVAS_HEIGHT = 220;
const MIN_PREVIEW_HEIGHT = 180;

function clampPreviewFraction(containerHeight: number, fraction: number): number {
  if (containerHeight <= 0) return DEFAULT_PREVIEW_FRACTION;
  const minPreview = Math.min(MIN_PREVIEW_HEIGHT, containerHeight / 2);
  const minCanvas = Math.min(MIN_CANVAS_HEIGHT, containerHeight / 2);
  const minFraction = minPreview / containerHeight;
  const maxFraction = 1 - minCanvas / containerHeight;
  return Math.min(maxFraction, Math.max(minFraction, fraction));
}

function VerticalStudioSplit({
  canvas,
  preview,
  className,
}: {
  canvas: ReactNode;
  preview: ReactNode;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fractionRef = useRef(DEFAULT_PREVIEW_FRACTION);
  const [containerHeight, setContainerHeight] = useState(0);
  const [previewFraction, setPreviewFraction] = useState(DEFAULT_PREVIEW_FRACTION);
  const [dragging, setDragging] = useState(false);
  fractionRef.current = previewFraction;

  useLayoutEffect(() => {
    const node = containerRef.current;
    if (!node) return;
    const observer = new ResizeObserver((entries) => {
      setContainerHeight(entries[0]?.contentRect.height ?? 0);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const setFromClientY = useCallback((clientY: number) => {
    const node = containerRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    if (rect.height <= 0) return;
    const bottomPx = rect.bottom - clientY;
    const next = clampPreviewFraction(rect.height, bottomPx / rect.height);
    fractionRef.current = next;
    setPreviewFraction(next);
  }, []);

  const onHandlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(true);
  }, []);

  const onHandleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      const delta = event.key === "ArrowUp" ? 0.04 : event.key === "ArrowDown" ? -0.04 : 0;
      if (delta === 0) return;
      event.preventDefault();
      const next = clampPreviewFraction(containerHeight, fractionRef.current + delta);
      fractionRef.current = next;
      setPreviewFraction(next);
    },
    [containerHeight],
  );

  const endDrag = useCallback(() => setDragging(false), []);
  const resolvedFraction = clampPreviewFraction(containerHeight, previewFraction);
  const previewHeight = containerHeight > 0 ? Math.round(containerHeight * resolvedFraction) : null;

  return (
    <div ref={containerRef} className={cn("flex h-full min-h-0 flex-col border-r border-border", className)}>
      <div
        className="min-h-0 overflow-hidden"
        style={previewHeight === null ? { flex: "1 1 60%" } : { height: containerHeight - previewHeight }}
      >
        {canvas}
      </div>
      {/* biome-ignore lint/a11y/useSemanticElements: this is an interactive splitter with keyboard + pointer resizing, not a passive hr. */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize video preview"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(resolvedFraction * 100)}
        tabIndex={0}
        onKeyDown={onHandleKeyDown}
        onPointerDown={onHandlePointerDown}
        className={cn(
          "relative h-px shrink-0 cursor-row-resize bg-border transition-colors hover:bg-accent",
          dragging && "bg-accent",
        )}
      >
        <span aria-hidden className="absolute -top-1.5 -bottom-1.5 inset-x-0 z-10" />
      </div>
      <div
        className="min-h-0 overflow-hidden"
        style={previewHeight === null ? { flex: "1 1 40%" } : { height: previewHeight }}
      >
        {preview}
      </div>
      {dragging && (
        <div
          className="fixed inset-0 z-50 cursor-row-resize"
          onPointerMove={(event) => setFromClientY(event.clientY)}
          onPointerUp={endDrag}
          onPointerLeave={endDrag}
        />
      )}
    </div>
  );
}

interface NodeUploadState {
  uploading: boolean;
  error: string | null;
}

export function VideoStudioPage() {
  const { projectId } = useParams<{ projectId?: string }>();
  const navigate = useNavigate();

  if (!projectId) return <SetupView onCreated={(id) => navigate(`/video-studio/${id}`, { replace: true })} />;

  return <Workspace key={projectId} projectId={projectId} />;
}

export function VideoStudioEmbeddedWorkspace({
  projectId,
  selectedShotId = null,
  selectedAssetId = null,
  active = true,
  onViewerTargetChange,
  onProjectBundleChange,
}: {
  projectId: string;
  selectedShotId?: string | null;
  selectedAssetId?: string | null;
  active?: boolean;
  onViewerTargetChange?: (target: {
    selectedShotId: string | null;
    selectedNodeType: VideoNodeType | null;
    selectedAssetId: string | null;
  }) => void;
  onProjectBundleChange?: (bundle: VideoStudioProjectBundle) => void;
}) {
  return (
    <Workspace
      key={projectId}
      projectId={projectId}
      embedded
      selectedShotId={selectedShotId}
      selectedAssetId={selectedAssetId}
      active={active}
      {...(onViewerTargetChange ? { onViewerTargetChange } : {})}
      {...(onProjectBundleChange ? { onProjectBundleChange } : {})}
    />
  );
}

function SetupView({ onCreated }: { onCreated: (id: string) => void }) {
  const goBack = useLeavePage("/video-studio");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createWithSettings = useCallback(
    async (settings: VideoSetupSettings) => {
      setSubmitting(true);
      setError(null);
      try {
        const project = await createVideoProject({
          platform: settings.platform,
          aspectRatio: settings.aspectRatio,
          durationTargetSeconds: settings.durationSeconds,
          objective: settings.objective || null,
          brandNotes: settings.brandNotes || null,
        });
        onCreated(project.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Couldn't create the project — try again.";
        setError(msg);
        toast.error(msg);
      } finally {
        setSubmitting(false);
      }
    },
    [onCreated],
  );

  return (
    <main className="h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(0.875rem,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
      <VideoStudioSetup
        className="mx-auto max-w-3xl"
        onBack={goBack}
        submitting={submitting}
        error={error}
        onComplete={(settings) => void createWithSettings(finalizeSettings(settings))}
        onSkip={() => void createWithSettings(skipDefaults())}
      />
    </main>
  );
}

function Workspace({
  projectId,
  embedded = false,
  selectedShotId = null,
  selectedAssetId = null,
  active = true,
  onViewerTargetChange,
  onProjectBundleChange,
}: {
  projectId: string;
  embedded?: boolean;
  selectedShotId?: string | null;
  selectedAssetId?: string | null;
  active?: boolean;
  onViewerTargetChange?: (target: {
    selectedShotId: string | null;
    selectedNodeType: VideoNodeType | null;
    selectedAssetId: string | null;
  }) => void;
  onProjectBundleChange?: (bundle: VideoStudioProjectBundle) => void;
}) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const goBack = useLeavePage("/video-studio");
  const initialSelectionSearch = searchParams.toString();
  const handoffFromAgent = searchParams.get("handoff") === "agent";
  const [bundle, setBundle] = useState<VideoStudioProjectBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [uploadStateByNode, setUploadStateByNode] = useState<Record<string, NodeUploadState>>({});
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [previewMode, setPreviewMode] = useState<"clip" | "final">("clip");
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // AI Storyboard is intentionally disabled (feature kept in code, not removed).
  // Flip to true to restore the header/canvas/mobile entry points + the dialog.
  const AI_STORYBOARD_ENABLED: boolean = false;
  const [storyboardOpen, setStoryboardOpen] = useState(false);
  const hydrate = useVideoStudioStore((s) => s.hydrate);
  const reset = useVideoStudioStore((s) => s.reset);
  const flush = useVideoStudioStore((s) => s.flush);
  const graphDirty = useVideoStudioStore((s) => s.graphDirty);
  const hydratedProjectId = useVideoStudioStore((s) => s.projectId);
  const graphNodes = useVideoStudioStore((s) => s.nodes);
  const selectedShotResultAssetId = useVideoStudioStore((s) =>
    selectedShotId ? (s.generationByNode[selectedShotId]?.resultAssetId ?? null) : null,
  );
  const saveError = useSaveError();
  useAppUpdateBlocker(shouldGuardVideoCanvasExit({ graphDirty, saveError }));
  const graphConflictRevision = useVideoStudioStore((s) => s.graphConflictRevision);
  const replaceFromServer = useVideoStudioStore((s) => s.replaceFromServer);
  const [reloadingConflict, setReloadingConflict] = useState(false);
  const appliedInitialSelectionRef = useRef<string | null>(null);

  // Surface an autosave failure once per false→true edge (not per retry) so a
  // silently-lost edit becomes visible; the header carries a persistent badge.
  const prevSaveErrorRef = useRef(false);
  useEffect(() => {
    if (saveError && !prevSaveErrorRef.current) {
      toast.error(
        graphConflictRevision === null
          ? "Couldn't save your latest changes — keep editing and we'll retry."
          : "The canvas changed elsewhere. Reload it before continuing.",
      );
    }
    prevSaveErrorRef.current = saveError;
  }, [graphConflictRevision, saveError]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const full = await getVideoProject(projectId);
      hydrate(full);
      setBundle({ project: full.videoProject, assets: full.assets });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load project");
    } finally {
      setLoading(false);
    }
  }, [projectId, hydrate]);

  useEffect(() => {
    void load();
    return () => {
      const state = useVideoStudioStore.getState();
      if (state.projectId !== projectId) return;
      if (!shouldGuardVideoCanvasExit({ graphDirty: state.graphDirty, saveError: state.saveError })) {
        reset();
        return;
      }
      // React cannot await effect cleanup. Keep this project's store snapshot
      // alive until its save settles, then reset only if another workspace has
      // not hydrated in the meantime.
      void state.flush().then(
        () => {
          const latest = useVideoStudioStore.getState();
          if (latest.projectId === projectId && !latest.graphDirty && !latest.saveError) latest.reset();
        },
        () => {
          // The router blocker keeps normal SPA/history exits on this page.
          // If an external owner unmounts it anyway, retain the dirty snapshot
          // for recovery and consume the rejection explicitly.
        },
      );
    };
  }, [load, projectId, reset]);

  // In-app navigation away from a dirty canvas is guarded by flushing on unmount
  // (the load effect's cleanup) and on visibilitychange/beforeunload below — not
  // by react-router's useBlocker, which requires a data router (the app mounts a
  // plain <BrowserRouter>, so useBlocker throws and crashes the page).

  useEffect(() => {
    if (bundle) onProjectBundleChange?.(bundle);
  }, [bundle, onProjectBundleChange]);

  // Pending initial-selection animation frames. Cancelled on unmount ONLY —
  // this effect re-runs whenever `graphNodes` changes identity (the SSE
  // connect re-hydrates the store right after load), and a dep-change cleanup
  // would cancel the scheduled selection before it ever applied, leaving the
  // ?focus_node handoff target unselected (flaky agent-handoff e2e).
  const initialSelectionFramesRef = useRef<number[]>([]);
  useEffect(
    () => () => {
      for (const frame of initialSelectionFramesRef.current) window.cancelAnimationFrame(frame);
    },
    [],
  );

  useEffect(() => {
    const selectionKey = `${projectId}?${initialSelectionSearch}`;
    if (loading || hydratedProjectId !== projectId || appliedInitialSelectionRef.current === selectionKey) return;
    const initialSelection = resolveInitialVideoStudioSelection(
      graphNodes,
      new URLSearchParams(initialSelectionSearch),
    );
    appliedInitialSelectionRef.current = selectionKey;
    if (!initialSelection) return;

    const firstFrame = window.requestAnimationFrame(() => {
      const secondFrame = window.requestAnimationFrame(() => {
        useVideoStudioStore.getState().selectNode(initialSelection);
      });
      initialSelectionFramesRef.current.push(secondFrame);
    });
    initialSelectionFramesRef.current.push(firstFrame);
  }, [graphNodes, hydratedProjectId, initialSelectionSearch, loading, projectId]);

  useEffect(() => {
    const requestedAssetId = selectedAssetId ?? selectedShotResultAssetId;
    if (!requestedAssetId || !bundle?.assets.some((asset) => asset.id === requestedAssetId)) return;
    setSelectedClipId(requestedAssetId);
    setPreviewMode("clip");
  }, [bundle?.assets, selectedAssetId, selectedShotResultAssetId]);

  const focusViewerAsset = useCallback(
    (assetId: string) => {
      setSelectedClipId(assetId);
      setPreviewMode("clip");
      const asset = bundle?.assets.find((candidate) => candidate.id === assetId);
      const shotId = asset?.nodeId ?? null;
      const node = shotId ? useVideoStudioStore.getState().nodes.find((candidate) => candidate.id === shotId) : null;
      onViewerTargetChange?.({
        selectedShotId: shotId,
        selectedNodeType: node?.nodeType ?? null,
        selectedAssetId: assetId,
      });
      if (shotId) useVideoStudioStore.getState().selectNode(shotId);
    },
    [bundle?.assets, onViewerTargetChange],
  );

  const handleReloadConflict = useCallback(async () => {
    if (!window.confirm("Reload the server canvas? Your unsaved local canvas edits will be discarded.")) return;
    setReloadingConflict(true);
    try {
      const full = await getVideoProject(projectId);
      replaceFromServer(full);
      setBundle({ project: full.videoProject, assets: full.assets });
      toast.success("Canvas reloaded with the latest changes.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't reload the latest canvas.");
    } finally {
      setReloadingConflict(false);
    }
  }, [projectId, replaceFromServer]);

  const handleOpenEditor = useCallback(async () => {
    if (!(await flushVideoCanvasBeforeNavigation({ graphDirty, saveError, flush }))) {
      toast.error("Couldn't save your changes — try again before opening the editor.");
      return;
    }
    navigate(`/video-studio/${projectId}/edit`);
  }, [flush, graphDirty, navigate, projectId, saveError]);

  const handleBack = useCallback(async () => {
    if (!(await flushVideoCanvasBeforeNavigation({ graphDirty, saveError, flush }))) {
      toast.error("Couldn't save your changes — try again before going back.");
      return;
    }
    goBack();
  }, [flush, goBack, graphDirty, saveError]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden" && shouldGuardVideoCanvasExit({ graphDirty, saveError })) {
        void flush().catch(() => {
          // The store retains the dirty snapshot and exposes saveError when
          // background persistence fails; consume the promise rejection here.
        });
      }
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!shouldGuardVideoCanvasExit({ graphDirty, saveError })) return;
      void flush().catch(() => {
        // beforeunload cannot await. The browser prompt remains the recovery
        // gate, while the store keeps the unsaved snapshot for same-page retry.
      });
      event.preventDefault();
      event.returnValue = "";
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [flush, graphDirty, saveError]);

  const handleRun = useCallback(
    async (nodeId: string) => {
      const blocker = generationRunBlockerForState(useVideoStudioStore.getState(), nodeId);
      if (blocker) {
        toast.error(blocker);
        return;
      }

      try {
        await flush();
      } catch (_err) {
        toast.error("Couldn't save your changes — try again before running.");
        return;
      }
      const setNodeGeneration = useVideoStudioStore.getState().setNodeGeneration;
      // Keep the prior take's resultAssetId through the re-run (merge omits it):
      // the completion dispatch reads it as the node's current sequence entry to
      // REPLACE scene-keyed. Nulling it here made the replace branch dead, so a
      // re-run blind-appended and duplicated the scene in the export.
      setNodeGeneration(nodeId, { status: "queued", error: null });
      try {
        await generateNode(projectId, nodeId);
      } catch (err) {
        if (isJobAlreadyInFlightError(err)) {
          toast.info("Already generating — give it a few seconds.");
          return;
        }
        setNodeGeneration(nodeId, { status: "pending", error: null });
        toast.error(generateErrorMessage(err));
      }
    },
    [projectId, flush],
  );

  const handleUpload = useCallback(
    async (nodeId: string, file: File) => {
      setUploadStateByNode((m) => ({ ...m, [nodeId]: { uploading: true, error: null } }));
      try {
        const init = await imageUploadInit(projectId, {
          mimeType: file.type || "application/octet-stream",
          sizeBytes: file.size,
          fileName: file.name,
        });
        await imageStreamUpload(init.putUrl, file);
        const asset = await imageUploadComplete(projectId, {
          uploadId: init.uploadId,
          mimeType: file.type || "application/octet-stream",
        });
        useVideoStudioStore.getState().updateNodeConfig(nodeId, {
          assetId: asset.id,
          assetLabel: file.name,
        });
        setBundle((b) => (b ? { ...b, assets: [...b.assets, asset] } : b));
        setUploadStateByNode((m) => ({ ...m, [nodeId]: { uploading: false, error: null } }));
      } catch (err) {
        const message = uploadErrorMessage(err);
        setUploadStateByNode((m) => ({ ...m, [nodeId]: { uploading: false, error: message } }));
        toast.error(message);
      }
    },
    [projectId],
  );

  const handleRetryUpload = useCallback((nodeId: string) => {
    setUploadStateByNode((m) => {
      const { [nodeId]: _drop, ...rest } = m;
      return rest;
    });
  }, []);

  const handleReorder = useCallback((nodeId: string, clipAssetIds: string[]) => {
    const state = useVideoStudioStore.getState();
    // An explicit reorder/remove is authoritative membership — mark curated so a
    // stale autosave or heal can't revert it (§ sequence-desync).
    state.updateNodeConfig(nodeId, { clipAssetIds, clipsCurated: true });
    if (state.finalExportAssetId) state.setExportStale(true);
  }, []);

  const handleExport = useCallback(async () => {
    setExporting(true);
    try {
      try {
        await flush();
      } catch (_err) {
        toast.error("Couldn't save your changes — try again before exporting.");
        return;
      }
      const job = await exportProject(projectId);
      useVideoStudioStore.getState().setExportJob({
        status: job.status,
        jobId: job.jobId,
        jobType: job.jobType,
        resultAssetId: null,
        error: null,
      });
      toast.info("Export started — we'll let you know when it's done.");
    } catch (err) {
      if (isExportAlreadyInFlightError(err)) {
        toast.info("Already exporting — hang tight.");
        return;
      }
      toast.error(exportErrorMessage(err));
    } finally {
      setExporting(false);
    }
  }, [projectId, flush]);

  const handleRenameProject = useCallback(
    async (next: string) => {
      const previous = bundle?.project.title;
      setBundle((b) => (b ? { ...b, project: { ...b.project, title: next } } : b));
      try {
        await updateVideoProject(projectId, { title: next });
      } catch (err) {
        if (previous !== undefined) {
          setBundle((b) => (b ? { ...b, project: { ...b.project, title: previous } } : b));
        }
        toast.error(`Couldn't rename — ${err instanceof Error ? err.message : "try again"}`);
      }
    },
    [projectId, bundle?.project.title],
  );

  // Change the project's output aspect from the player's ratio buttons. The
  // backend transaction owns export_stale; its project event/reconcile updates
  // the store so this client never invents server-owned persistence state.
  const handleAspectChange = useCallback(
    async (next: VideoAspectRatio) => {
      const previous = bundle?.project.aspectRatio;
      if (previous === next) return;
      setBundle((b) => (b ? { ...b, project: { ...b.project, aspectRatio: next } } : b));
      try {
        await updateVideoProject(projectId, { aspectRatio: next });
      } catch (err) {
        if (previous !== undefined) {
          setBundle((b) => (b ? { ...b, project: { ...b.project, aspectRatio: previous } } : b));
        }
        toast.error(`Couldn't change the aspect — ${err instanceof Error ? err.message : "try again"}`);
      }
    },
    [projectId, bundle?.project.aspectRatio],
  );

  const [savingModelPolicy, setSavingModelPolicy] = useState(false);
  const handleExcludedVideoModelsChange = useCallback(
    async (next: string[]) => {
      const previous = bundle?.project.excludedVideoModels ?? [];
      setBundle((current) =>
        current ? { ...current, project: { ...current.project, excludedVideoModels: next } } : current,
      );
      setSavingModelPolicy(true);
      try {
        const updated = await updateVideoProject(projectId, { excludedVideoModels: next });
        setBundle((current) => (current ? { ...current, project: updated } : current));
      } catch (err) {
        setBundle((current) =>
          current ? { ...current, project: { ...current.project, excludedVideoModels: previous } } : current,
        );
        toast.error(`Couldn't update model policy — ${err instanceof Error ? err.message : "try again"}`);
      } finally {
        setSavingModelPolicy(false);
      }
    },
    [bundle?.project.excludedVideoModels, projectId],
  );

  // "Use" a draft take for its scene: make it the clip the scene contributes to
  // the single clip_sequence. We SET clipAssetIds directly (the same reliable
  // path reorder uses) rather than the swap route — the swap 400s with
  // "old_asset_id is not in this clip sequence" whenever the client's view of the
  // sequence drifts from the server's. Replace the scene's existing entry
  // (matched by its producing node) in place, or append if not yet sequenced.
  const handleUseTake = useCallback(
    async (sceneNodeId: string, _oldAssetId: string, newAssetId: string) => {
      const state = useVideoStudioStore.getState();
      const sequence = state.nodes.find((n) => n.nodeType === "clip_sequence");
      if (!sequence) {
        toast.error("No clip sequence to update yet.");
        return;
      }
      const rawIds = (sequence.config as { clipAssetIds?: unknown }).clipAssetIds;
      const clipIds = Array.isArray(rawIds) ? rawIds.filter((x): x is string => typeof x === "string") : [];
      // Asset→producing-node map: start from the page asset list, then overlay
      // this session's in-flight results so a clip generated this session (not
      // yet in bundle.assets) still resolves to its scene and REPLACES rather
      // than appends.
      const nodeByAsset = new Map((bundle?.assets ?? []).map((a) => [a.id, a.nodeId] as const));
      for (const [nodeId, gen] of Object.entries(state.generationByNode)) {
        if (gen.resultAssetId) nodeByAsset.set(gen.resultAssetId, nodeId);
      }
      const next = setSceneClip({ clipAssetIds: clipIds, nodeByAsset, sceneNodeId, newAssetId });
      if (next.length === clipIds.length && next.every((id, i) => id === clipIds[i])) return; // no-op
      try {
        state.updateNodeConfig(sequence.id, { clipAssetIds: next, clipsCurated: true });
        state.setExportStale(true);
        await state.flush();
        focusViewerAsset(newAssetId);
      } catch (err) {
        toast.error(`Couldn't switch the take — ${err instanceof Error ? err.message : "try again"}`);
      }
    },
    [bundle?.assets, focusViewerAsset],
  );

  // Delete a draft take: the store calls the API; on success (or a 404 meaning
  // it was already gone) drop it from the page-owned asset list so the strip
  // re-derives without it. The backend refuses an in-use take or the final cut.
  const handleDeleteTake = useCallback(async (assetId: string) => {
    try {
      await useVideoStudioStore.getState().deleteAsset(assetId);
      setBundle((b) => (b ? { ...b, assets: b.assets.filter((a) => a.id !== assetId) } : b));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        setBundle((b) => (b ? { ...b, assets: b.assets.filter((a) => a.id !== assetId) } : b));
      }
      toast.error(deleteTakeErrorMessage(err));
    }
  }, []);

  if (loading && !bundle) return <LoadingState embedded={embedded} />;
  if (error && !bundle) return <ErrorState embedded={embedded} message={error} onRetry={() => void load()} />;
  if (!bundle) return null;

  return (
    <VideoStudioEventsProvider
      projectId={projectId}
      onReconcile={(full) => setBundle((b) => (b ? { ...b, assets: full.assets } : b))}
    >
      <HydratedWorkspace
        projectId={projectId}
        project={bundle.project}
        assets={bundle.assets}
        embedded={embedded}
        active={active}
        graphConflictRevision={graphConflictRevision}
        reloadingConflict={reloadingConflict}
        exporting={exporting}
        uploadStateByNode={uploadStateByNode}
        selectedClipId={selectedClipId}
        previewMode={previewMode}
        onRun={handleRun}
        onUpload={handleUpload}
        onRetryUpload={handleRetryUpload}
        onReorder={handleReorder}
        onExport={() => void handleExport()}
        onSelectClip={focusViewerAsset}
        onSelectFinal={() => setPreviewMode("final")}
        onUseTake={(sceneNodeId, oldAssetId, newAssetId) => void handleUseTake(sceneNodeId, oldAssetId, newAssetId)}
        onDeleteTake={(assetId) => void handleDeleteTake(assetId)}
        onAspectChange={(ratio) => void handleAspectChange(ratio)}
        savingModelPolicy={savingModelPolicy}
        onExcludedVideoModelsChange={(models) => void handleExcludedVideoModelsChange(models)}
        onRenameTitle={(next) => void handleRenameProject(next)}
        onShowShortcuts={() => setShortcutsOpen(true)}
        onBack={embedded ? undefined : () => void handleBack()}
        onOpenAgentStoryboard={AI_STORYBOARD_ENABLED ? () => setStoryboardOpen(true) : undefined}
        onOpenEditor={embedded ? undefined : () => void handleOpenEditor()}
        onReloadConflict={() => void handleReloadConflict()}
        handoffFromAgent={handoffFromAgent}
      />
      <VideoStudioShortcuts open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      {AI_STORYBOARD_ENABLED && (
        <VideoStudioAgentStoryboard
          open={storyboardOpen}
          onClose={() => setStoryboardOpen(false)}
          onApplied={load}
          projectId={projectId}
          projectTitle={bundle.project.title}
          objective={bundle.project.objective}
          platform={bundle.project.platform}
          durationSeconds={bundle.project.durationTargetSeconds}
        />
      )}
    </VideoStudioEventsProvider>
  );
}

interface HydratedWorkspaceProps {
  projectId: string;
  project: VideoProject;
  assets: readonly VideoAsset[];
  embedded?: boolean;
  active?: boolean;
  graphConflictRevision: number | null;
  reloadingConflict: boolean;
  exporting: boolean;
  uploadStateByNode: Record<string, NodeUploadState>;
  selectedClipId: string | null;
  previewMode: "clip" | "final";
  onRun: (nodeId: string) => void;
  onUpload: (nodeId: string, file: File) => void;
  onRetryUpload: (nodeId: string) => void;
  onReorder: (nodeId: string, clipAssetIds: string[]) => void;
  onExport: () => void;
  onSelectClip: (clipId: string) => void;
  onSelectFinal: () => void;
  onUseTake: (sceneNodeId: string, oldAssetId: string, newAssetId: string) => void;
  onDeleteTake: (assetId: string) => void;
  onAspectChange: (ratio: VideoAspectRatio) => void;
  savingModelPolicy: boolean;
  onExcludedVideoModelsChange: (models: string[]) => void;
  onRenameTitle: (next: string) => void;
  onShowShortcuts: () => void;
  onBack?: (() => void) | undefined;
  onOpenAgentStoryboard?: (() => void) | undefined;
  onOpenEditor?: (() => void) | undefined;
  onReloadConflict: () => void;
  handoffFromAgent: boolean;
}

function HydratedWorkspace({
  projectId,
  project,
  assets,
  embedded = false,
  active = true,
  graphConflictRevision,
  reloadingConflict,
  exporting,
  uploadStateByNode,
  selectedClipId,
  previewMode,
  onRun,
  onUpload,
  onRetryUpload,
  onReorder,
  onExport,
  onSelectClip,
  onSelectFinal,
  onUseTake,
  onDeleteTake,
  onAspectChange,
  savingModelPolicy,
  onExcludedVideoModelsChange,
  onRenameTitle,
  onShowShortcuts,
  onBack,
  onOpenAgentStoryboard,
  onOpenEditor,
  onReloadConflict,
  handoffFromAgent,
}: HydratedWorkspaceProps) {
  const { isMobile } = useBreakpoint();
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const [containerWidth, setContainerWidth] = useState(0);
  const nodes = useVideoStudioStore((s) => s.nodes);
  const edges = useVideoStudioStore((s) => s.edges);
  const selectedNodeId = useVideoStudioStore((s) => s.selectedNodeId);
  const generationByNode = useVideoStudioStore((s) => s.generationByNode);
  const finalExportAssetId = useVideoStudioStore((s) => s.finalExportAssetId);
  const exportJob = useVideoStudioStore((s) => s.exportJob);
  const exportStale = useVideoStudioStore((s) => s.exportStale);
  const saveError = useSaveError();
  const finalVideoUrl = finalExportAssetId ? videoAssetUrl(projectId, finalExportAssetId) : null;
  const finalAsset = useMemo(
    () => (finalExportAssetId ? (assets.find((asset) => asset.id === finalExportAssetId) ?? null) : null),
    [assets, finalExportAssetId],
  );
  const finalDurationSeconds =
    finalAsset?.durationSeconds == null
      ? null
      : Number.isFinite(Number(finalAsset.durationSeconds))
        ? Number(finalAsset.durationSeconds)
        : null;
  const downloadFileName = downloadFileNameFor(project.title);

  const qualityReport = useVideoStudioStore((s) =>
    finalExportAssetId ? s.qualityReports[finalExportAssetId] : undefined,
  );
  const hasQualityReport = qualityReport !== undefined;
  const [previewTab, setPreviewTab] = useState<"preview" | "review">("preview");
  const [embeddedSurface, setEmbeddedSurface] = useState<"canvas" | "inspector">("canvas");
  const compact = shouldUseCompactVideoStudio({ isMobileViewport: isMobile, embedded, containerWidth });
  const setWorkspaceBoundary = useCallback((node: HTMLDivElement | null) => {
    resizeObserverRef.current?.disconnect();
    resizeObserverRef.current = null;
    workspaceRef.current = node;
    if (!node) return;
    const observer = new ResizeObserver((entries) => setContainerWidth(entries[0]?.contentRect.width ?? 0));
    observer.observe(node);
    resizeObserverRef.current = observer;
  }, []);
  useEffect(() => () => resizeObserverRef.current?.disconnect(), []);

  const selectPreviewTabFromKey = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, current: "preview" | "review") => {
      const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
      const backward = event.key === "ArrowLeft" || event.key === "ArrowUp";
      const edge = event.key === "Home" || event.key === "End";
      if (!forward && !backward && !edge) return;
      event.preventDefault();
      const next =
        event.key === "Home"
          ? "preview"
          : event.key === "End"
            ? "review"
            : current === "preview"
              ? "review"
              : "preview";
      setPreviewTab(next);
      window.requestAnimationFrame(() => {
        workspaceRef.current?.querySelector<HTMLButtonElement>(`[data-preview-tab="${next}"]`)?.focus();
      });
    },
    [],
  );

  useEffect(() => {
    const shortcutsActive = isVideoStudioShortcutInScope({
      active,
      compact,
      embedded,
      embeddedSurface,
      targetInBoundary: true,
    });
    if (!shortcutsActive) return;
    const handler = (event: KeyboardEvent) => {
      const target = event.target;
      const boundary = workspaceRef.current;
      if (
        !(target instanceof HTMLElement) ||
        !isVideoStudioShortcutInScope({
          active,
          compact,
          embedded,
          embeddedSurface,
          targetInBoundary: Boolean(boundary?.contains(target)),
        })
      ) {
        return;
      }
      const inField =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable;

      if (event.key === "?" && !inField) {
        event.preventDefault();
        onShowShortcuts();
        return;
      }
      if (!(event.metaKey || event.ctrlKey) || event.key !== "Enter") return;
      const state = useVideoStudioStore.getState();
      const id = state.selectedNodeId;
      const node = id ? state.nodes.find((candidate) => candidate.id === id) : null;
      if (!id || !node || (node.nodeType !== "image_generation" && node.nodeType !== "video_generation")) return;
      if (isInFlightJobStatus(state.generationByNode[id]?.status) || generationRunBlockerForState(state, id)) return;
      const runTrigger = findVideoStudioRunTrigger(boundary, id);
      if (!runTrigger || runTrigger.disabled) return;
      event.preventDefault();
      runTrigger.click();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [active, compact, embedded, embeddedSurface, onShowShortcuts]);
  const activePreviewTab = previewTab === "review" && hasQualityReport ? "review" : "preview";
  const verdictDot =
    qualityReport?.overallVerdict === "PASS"
      ? "bg-success"
      : qualityReport?.overallVerdict === "NEEDS_WORK"
        ? "bg-warning"
        : hasQualityReport
          ? "bg-error"
          : "bg-border";
  const reviewTabLabel = qualityReport?.reviewMode === "visual" ? "Visual review" : "Metadata checks";

  const exportGate = evaluateExportGate(nodes);
  const exportFlow = summarizeExportFlow({ nodes, finalExportAssetId, exportStale });
  const exportInFlight = isInFlightJobStatus(exportJob?.status);
  const visibleExportFlow = exportInFlight
    ? {
        ...exportFlow,
        label: "Exporting final MP4",
        helper: `Combining ${exportFlow.clipCount} ${exportFlow.clipCount === 1 ? "clip" : "clips"} into one file.`,
        tone: "neutral" as const,
      }
    : exportJob?.status === "failed" || exportJob?.status === "expired"
      ? {
          ...exportFlow,
          label: exportJob.status === "expired" ? "Export expired" : "Export failed",
          helper: exportJob.error ?? "Try exporting again.",
          tone: "warning" as const,
        }
      : exportJob?.status === "cancelled"
        ? {
            ...exportFlow,
            label: "Export cancelled",
            helper: "Start export again when the sequence is ready.",
            tone: "warning" as const,
          }
        : exportFlow;
  const selectedNode = selectedNodeId ? (nodes.find((node) => node.id === selectedNodeId) ?? null) : null;
  const handoffShotNodes = useMemo(() => nodes.filter((node) => node.nodeType === "video_generation"), [nodes]);
  const handoffShotCount = handoffShotNodes.length;
  const handoffReadyClipCount = handoffShotNodes.filter((node) => {
    const generation = generationByNode[node.id];
    return generation?.status === "completed" && Boolean(generation.resultAssetId);
  }).length;
  const handoffReviewNodeId =
    handoffShotNodes.find((node) => {
      const generation = generationByNode[node.id];
      return generation?.status !== "completed" || !generation.resultAssetId;
    })?.id ??
    handoffShotNodes[0]?.id ??
    null;
  const handoffSequenceSelected = selectedNode?.nodeType === "clip_sequence";
  const handoffShotSelected = selectedNode?.nodeType === "video_generation";
  const selectSequenceNode = useCallback(() => {
    const sequence = useVideoStudioStore.getState().nodes.find((node) => node.nodeType === "clip_sequence");
    if (sequence) useVideoStudioStore.getState().selectNode(sequence.id);
  }, []);
  const selectReviewShotNode = useCallback(() => {
    if (handoffReviewNodeId) useVideoStudioStore.getState().selectNode(handoffReviewNodeId);
  }, [handoffReviewNodeId]);

  // SSE-fallback poll: while an export is in flight, reconcile its terminal
  // state from the durable job row even if the completion event never arrives
  // (dropped stream, proxy hiccup). Completion routes through the same store
  // actions as the SSE dispatch, so both rails stay behaviorally identical.
  const exportJobId = exportJob?.jobId ?? null;
  const exportJobInFlight = isInFlightJobStatus(exportJob?.status);
  useEffect(() => {
    if (!exportJobId || !exportJobInFlight) return;
    let cancelled = false;
    const timer = setInterval(() => {
      getJob(projectId, exportJobId)
        .then((job) => {
          if (cancelled) return;
          const store = useVideoStudioStore.getState();
          if (job.status === "completed" && job.resultAssetId) {
            store.setFinalExport(job.resultAssetId, exportJobId);
          } else if (job.status === "failed" || job.status === "cancelled" || job.status === "expired") {
            store.setExportJob({ status: job.status, jobId: exportJobId, error: job.error });
          }
        })
        .catch(() => {});
    }, EXPORT_JOB_POLL_FALLBACK_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [projectId, exportJobId, exportJobInFlight]);

  const lastFocusedFinalRef = useRef(finalExportAssetId);
  useEffect(() => {
    if (finalExportAssetId && finalExportAssetId !== lastFocusedFinalRef.current) {
      lastFocusedFinalRef.current = finalExportAssetId;
      onSelectFinal();
      setPreviewTab("preview");
    }
  }, [finalExportAssetId, onSelectFinal]);

  // Memoized — these run on every render (canvas drags, SSE deltas re-render the page).
  const playerClips = useMemo(
    () =>
      derivePlayerClips(nodes, assets).map((c) => ({
        id: c.id,
        url: videoAssetUrl(projectId, c.id),
        label: c.label,
      })),
    [nodes, assets, projectId],
  );
  const scenes = useMemo(() => takesByScene({ nodes, edges, assets }), [nodes, edges, assets]);
  const allTakeIds = useMemo(() => new Set(scenes.flatMap((s) => s.takes).map((t) => t.id)), [scenes]);
  const resolvedSelectedClipId =
    selectedClipId && allTakeIds.has(selectedClipId)
      ? selectedClipId
      : (scenes[0]?.selectedAssetId ?? playerClips[0]?.id ?? null);
  const resolvedMode: "clip" | "final" = previewMode === "final" && finalVideoUrl ? "final" : "clip";
  // Comments anchor to whichever asset is on screen: the final cut or the selected clip.
  const commentAssetId = (resolvedMode === "final" ? finalExportAssetId : resolvedSelectedClipId) ?? undefined;

  if (compact) {
    return (
      <div ref={setWorkspaceBoundary} className="relative h-full min-h-0">
        {graphConflictRevision !== null ? (
          <div
            role="alert"
            className="absolute inset-x-3 top-3 z-20 flex items-center justify-between gap-3 rounded-md border border-amber-600/30 bg-amber-500/10 p-3 text-sm text-amber-700 shadow-sm dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-300"
          >
            <div className="min-w-0">
              <p className="font-medium">Canvas changed elsewhere</p>
              <p className="truncate text-xs">Reload to continue editing the latest version.</p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onReloadConflict}
              disabled={reloadingConflict}
              title={`The server canvas is at revision ${graphConflictRevision}. Reloading discards unsaved local edits.`}
              className="shrink-0"
            >
              {reloadingConflict ? <Loader2 className="size-3 animate-spin" /> : null}
              Reload
            </Button>
          </div>
        ) : null}
        <VideoStudioMobileView
          projectId={projectId}
          finalVideoUrl={finalVideoUrl}
          assets={assets}
          title={project.title}
          platform={project.platform}
          durationSeconds={project.durationTargetSeconds}
          handoffFromAgent={handoffFromAgent}
          handoffShotCount={handoffShotCount}
          handoffReadyClipCount={handoffReadyClipCount}
          handoffSequenceSelected={handoffSequenceSelected}
          handoffShotSelected={handoffShotSelected}
          onSelectHandoffSequence={selectSequenceNode}
          onSelectHandoffShot={handoffReviewNodeId ? selectReviewShotNode : undefined}
          onOpenAgentStoryboard={onOpenAgentStoryboard}
          onRun={onRun}
          inspector={
            <div className="overflow-hidden rounded-lg border border-border bg-white">
              <VideoProductionPanel
                platform={project.platform}
                aspectRatio={project.aspectRatio}
                durationTargetSeconds={project.durationTargetSeconds}
                durationSeconds={finalDurationSeconds}
                clipCount={playerClips.length}
                objective={project.objective}
                brandNotes={project.brandNotes}
                persistedReport={qualityReport ?? null}
              />
              <VideoStudioInspector
                className="border-l-0"
                excludedVideoModels={project.excludedVideoModels}
                modelPolicySaving={savingModelPolicy}
                onExcludedVideoModelsChange={onExcludedVideoModelsChange}
              />
            </div>
          }
          headerAction={
            <div className="flex items-center gap-1">
              {!embedded ? (
                <VideoStudioAgentCanvasLauncher videoProjectId={projectId} videoTitle={project.title} />
              ) : null}
              <Button size="sm" disabled={exporting || exportInFlight || !exportGate.canExport} onClick={onExport}>
                {exporting || exportInFlight ? "Exporting…" : finalVideoUrl && exportStale ? "Re-export" : "Export"}
              </Button>
            </div>
          }
          embedded={embedded}
        />
      </div>
    );
  }

  const canvasSurface = (
    <VerticalStudioSplit
      canvas={
        <div className="relative h-full">
          <VideoStudioCanvas
            projectId={projectId}
            active={active && (!embedded || embeddedSurface === "canvas")}
            uploadStateByNode={uploadStateByNode}
            onRun={onRun}
            onUpload={onUpload}
            onRetryUpload={onRetryUpload}
            onReorder={onReorder}
            onOpenAgentStoryboard={onOpenAgentStoryboard}
            className="h-full bg-canvas"
          />
        </div>
      }
      preview={
        <section aria-label="Video preview" className="flex h-full min-h-0 flex-col gap-2 bg-white px-4 py-3">
          {hasQualityReport ? (
            <div
              role="tablist"
              aria-label={`Preview or ${reviewTabLabel.toLowerCase()}`}
              className="flex items-center gap-0.5 self-start rounded-md bg-surface p-0.5"
            >
              <button
                type="button"
                role="tab"
                data-preview-tab="preview"
                aria-selected={activePreviewTab === "preview"}
                tabIndex={activePreviewTab === "preview" ? 0 : -1}
                onClick={() => setPreviewTab("preview")}
                onKeyDown={(event) => selectPreviewTabFromKey(event, "preview")}
                className={cn(
                  "rounded-sm px-2.5 py-0.5 text-xs font-medium transition-colors",
                  activePreviewTab === "preview"
                    ? "bg-white text-text-primary shadow-soft"
                    : "text-text-secondary hover:text-text-primary",
                )}
              >
                Preview
              </button>
              <button
                type="button"
                role="tab"
                data-preview-tab="review"
                aria-selected={activePreviewTab === "review"}
                tabIndex={activePreviewTab === "review" ? 0 : -1}
                onClick={() => setPreviewTab("review")}
                onKeyDown={(event) => selectPreviewTabFromKey(event, "review")}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-sm px-2.5 py-0.5 text-xs font-medium transition-colors",
                  activePreviewTab === "review"
                    ? "bg-white text-text-primary shadow-soft"
                    : "text-text-secondary hover:text-text-primary",
                )}
              >
                <span className={cn("size-1.5 rounded-full", verdictDot)} aria-hidden="true" />
                {reviewTabLabel}
              </button>
            </div>
          ) : (
            <span className="text-xs font-semibold uppercase tracking-wider text-text-muted">Preview</span>
          )}
          {activePreviewTab === "review" ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <VideoQualityReportPanel assetId={finalExportAssetId} />
            </div>
          ) : (
            <div className="min-h-0 flex-1">
              <VideoPlayer
                clips={playerClips}
                scenes={scenes}
                projectId={projectId}
                selectedClipId={resolvedSelectedClipId}
                finalVideoUrl={finalVideoUrl}
                mode={resolvedMode}
                aspectRatio={project.aspectRatio}
                exportStale={exportStale}
                onAspectChange={onAspectChange}
                onSelectClip={onSelectClip}
                onSelectFinal={onSelectFinal}
                onUseTake={onUseTake}
                onDeleteTake={onDeleteTake}
                commentAssetId={commentAssetId}
              />
            </div>
          )}
        </section>
      }
    />
  );
  const inspectorSurface = (
    <div className="flex h-full min-h-0 flex-col bg-white">
      <VideoProductionPanel
        platform={project.platform}
        aspectRatio={project.aspectRatio}
        durationTargetSeconds={project.durationTargetSeconds}
        durationSeconds={finalDurationSeconds}
        clipCount={playerClips.length}
        objective={project.objective}
        brandNotes={project.brandNotes}
        persistedReport={qualityReport ?? null}
      />
      <VideoStudioInspector
        className="min-h-0 flex-1"
        excludedVideoModels={project.excludedVideoModels}
        modelPolicySaving={savingModelPolicy}
        onExcludedVideoModelsChange={onExcludedVideoModelsChange}
      />
    </div>
  );

  return (
    <div
      ref={setWorkspaceBoundary}
      className={cn(
        "flex w-full flex-col bg-surface text-text-primary",
        embedded
          ? "h-full"
          : "h-app-screen pl-[max(0px,var(--app-inset-left))] pr-[max(0px,var(--app-inset-right))] pt-[max(0px,var(--app-inset-top))] pb-[max(0px,var(--app-inset-bottom))]",
      )}
    >
      <VideoStudioHeader
        title={project.title}
        onBack={embedded ? undefined : onBack}
        platform={project.platform}
        durationSeconds={project.durationTargetSeconds}
        exporting={exporting || exportInFlight}
        exportGate={exportGate}
        exportFlow={visibleExportFlow}
        finalVideoUrl={finalVideoUrl}
        downloadFileName={downloadFileName}
        exportStale={exportStale}
        saveError={saveError}
        graphConflictRevision={graphConflictRevision}
        reloadingConflict={reloadingConflict}
        onExport={onExport}
        onRenameTitle={onRenameTitle}
        onShowShortcuts={onShowShortcuts}
        onOpenAgentStoryboard={onOpenAgentStoryboard}
        onOpenEditor={onOpenEditor}
        onReloadConflict={onReloadConflict}
        agentCanvasAction={
          embedded ? null : (
            <VideoStudioAgentCanvasLauncher videoProjectId={projectId} videoTitle={project.title} variant="outline" />
          )
        }
      />
      {handoffFromAgent ? (
        <AgentHandoffNotice
          shotCount={handoffShotCount}
          readyClipCount={handoffReadyClipCount}
          sequenceSelected={handoffSequenceSelected}
          shotSelected={handoffShotSelected}
          onSelectSequence={selectSequenceNode}
          onSelectShot={handoffReviewNodeId ? selectReviewShotNode : undefined}
        />
      ) : null}
      {embedded ? (
        <Tabs
          value={embeddedSurface}
          onValueChange={(value) => setEmbeddedSurface(value as "canvas" | "inspector")}
          className="min-h-0 flex-1 gap-0"
        >
          <TabsList
            variant="line"
            aria-label="Video Studio editing surfaces"
            className="h-9 w-full shrink-0 justify-start rounded-none border-b border-border bg-white px-3"
          >
            <TabsTrigger value="canvas" className="flex-none text-xs">
              Canvas & timeline
            </TabsTrigger>
            <TabsTrigger value="inspector" className="flex-none text-xs">
              Production & inspector
            </TabsTrigger>
          </TabsList>
          <div className="relative min-h-0 flex-1">
            <TabsContent
              value="canvas"
              forceMount
              className="absolute inset-0 min-h-0 overflow-hidden data-[state=inactive]:hidden"
            >
              {canvasSurface}
            </TabsContent>
            <TabsContent value="inspector" className="absolute inset-0 min-h-0 overflow-y-auto">
              {inspectorSurface}
            </TabsContent>
          </div>
        </Tabs>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[1fr_360px] grid-rows-[minmax(0,1fr)]">
          {canvasSurface}
          {inspectorSurface}
        </div>
      )}
    </div>
  );
}

function AgentHandoffNotice({
  shotCount,
  readyClipCount,
  sequenceSelected,
  shotSelected,
  onSelectSequence,
  onSelectShot,
}: {
  shotCount: number;
  readyClipCount: number;
  sequenceSelected: boolean;
  shotSelected: boolean;
  onSelectSequence: () => void;
  onSelectShot?: (() => void) | undefined;
}) {
  const statusLabel = shotSelected ? "shot selected" : sequenceSelected ? "sequence selected" : "canvas ready";
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border bg-accent-muted px-4 py-2 text-xs">
      <div className="flex min-w-0 items-center gap-2 text-text-secondary">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-white text-accent shadow-soft">
          <VideoGenerationIcon className="size-3.5" />
        </span>
        <div className="min-w-0">
          <p className="truncate font-medium text-text-primary">Agent-created sequence loaded</p>
          <p className="truncate text-text-muted">
            {readyClipCount}/{shotCount} clips ready · {statusLabel}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {onSelectShot && !shotSelected ? (
          <button
            type="button"
            onClick={onSelectShot}
            className="rounded-md border border-border bg-white px-2.5 py-1 font-medium text-text-secondary transition-colors hover:text-text-primary"
          >
            Review first shot
          </button>
        ) : null}
        {!sequenceSelected ? (
          <button
            type="button"
            onClick={onSelectSequence}
            className="rounded-md border border-border bg-white px-2.5 py-1 font-medium text-text-secondary transition-colors hover:text-text-primary"
          >
            Select sequence
          </button>
        ) : null}
      </div>
    </div>
  );
}

function LoadingState({ embedded = false }: { embedded?: boolean }) {
  return (
    <main
      className={cn(
        "flex w-full flex-col bg-surface",
        embedded
          ? "h-full min-h-0"
          : "h-app-screen pl-[max(0px,var(--app-inset-left))] pr-[max(0px,var(--app-inset-right))] pt-[max(0px,var(--app-inset-top))] pb-[max(0px,var(--app-inset-bottom))]",
      )}
      aria-busy="true"
    >
      <div className="flex items-center justify-between border-b border-border bg-white px-4 py-3">
        <div className="flex items-center gap-2">
          <Skeleton className="size-7 rounded-md" />
          <div className="flex flex-col gap-1">
            <Skeleton className="h-3 w-32" />
            <Skeleton className="h-2 w-20" />
          </div>
        </div>
        <Skeleton className="h-7 w-20" />
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[1fr_360px]">
        <div className="grid min-h-0 grid-rows-[1fr_minmax(0,300px)] border-r border-border">
          <div
            className="relative min-h-0 overflow-hidden bg-canvas"
            style={{
              backgroundImage: "radial-gradient(circle, var(--color-canvas-dot) 1.5px, transparent 1.5px)",
              backgroundSize: "20px 20px",
            }}
          >
            <div className="absolute inset-0 grid grid-cols-3 items-center justify-items-center gap-6 px-10">
              {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-44 w-64 rounded-lg" />
              ))}
            </div>
          </div>
          <div className="flex min-h-0 flex-col gap-2 border-t border-border bg-white px-4 py-3">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-full w-full rounded-md" />
          </div>
        </div>
        <aside className="flex h-full flex-col gap-3 border-l border-border bg-white px-4 py-4">
          <Skeleton className="h-3 w-28" />
          <Skeleton className="h-20 w-full rounded-md" />
          <Skeleton className="h-3 w-16" />
          <Skeleton className="h-8 w-full rounded-md" />
        </aside>
      </div>
      <span className="sr-only">Loading project…</span>
    </main>
  );
}

function ErrorState({
  message,
  onRetry,
  embedded = false,
}: {
  message: string;
  onRetry: () => void;
  embedded?: boolean;
}) {
  return (
    <main
      className={cn(
        "flex items-center justify-center bg-surface",
        embedded
          ? "h-full min-h-0 px-4"
          : "h-app-screen pl-[max(1rem,var(--app-inset-left))] pr-[max(1rem,var(--app-inset-right))] pt-[max(1rem,var(--app-inset-top))] pb-[max(1rem,var(--app-inset-bottom))]",
      )}
    >
      <div className="flex w-full max-w-md flex-col items-center gap-3 rounded-lg border border-border bg-white px-5 py-6 text-center">
        <ExclamationTriangleIcon className="size-5 text-error" />
        <h2 className="text-sm font-semibold text-text-primary">Couldn't load the project</h2>
        <p className="text-xs text-text-muted">{message}</p>
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </main>
  );
}
