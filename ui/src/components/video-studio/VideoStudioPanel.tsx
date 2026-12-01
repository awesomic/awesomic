import { ExternalLink, Eye, Loader2, RefreshCcw, Video } from "lucide-react";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  listVideoProjects,
  type VideoAsset,
  type VideoNodeType,
  type VideoProject,
  videoAssetUrl,
} from "../../api/video-studio";
import { VideoStudioEmbeddedWorkspace, type VideoStudioProjectBundle } from "../../pages/VideoStudioPage";
import { useVideoStudioStore } from "../../stores/video-studio-store";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";
import { type SceneTakes, takesByScene } from "./scene-versions";
import { VideoPlayer } from "./VideoPlayer";

export type FocusedViewerTarget =
  | { kind: "shot"; shotId: string | null; assetId: string | null }
  | { kind: "final"; shotId: null; assetId: string }
  | { kind: "empty"; shotId: null; assetId: null };

/** Resolve route/store focus without letting an available final cut override a shot. */
export function resolveFocusedViewerTarget({
  selectedShotId,
  selectedAssetId,
  selectedNodeId,
  selectedNodeResultAssetId,
  finalExportAssetId,
  scenes,
}: {
  selectedShotId: string | null;
  selectedAssetId: string | null;
  selectedNodeId: string | null;
  selectedNodeResultAssetId: string | null;
  finalExportAssetId: string | null;
  scenes: readonly SceneTakes[];
}): FocusedViewerTarget {
  const assetScene = selectedAssetId
    ? (scenes.find((scene) => scene.takes.some((take) => take.id === selectedAssetId)) ?? null)
    : null;
  const focusedShotId = selectedShotId ?? assetScene?.sceneNodeId ?? selectedNodeId;

  if (focusedShotId) {
    const scene = scenes.find((candidate) => candidate.sceneNodeId === focusedShotId) ?? null;
    const explicitShotAsset =
      selectedAssetId &&
      selectedAssetId !== finalExportAssetId &&
      (!scene || scene.takes.some((take) => take.id === selectedAssetId))
        ? selectedAssetId
        : null;
    return {
      kind: "shot",
      shotId: focusedShotId,
      assetId: explicitShotAsset ?? scene?.selectedAssetId ?? selectedNodeResultAssetId,
    };
  }

  if (selectedAssetId && selectedAssetId === finalExportAssetId) {
    return { kind: "final", shotId: null, assetId: selectedAssetId };
  }
  if (selectedAssetId) return { kind: "shot", shotId: null, assetId: selectedAssetId };
  if (finalExportAssetId) return { kind: "final", shotId: null, assetId: finalExportAssetId };
  return { kind: "empty", shotId: null, assetId: null };
}

interface VideoStudioPanelProps {
  taskId: string;
  projectId: string | null;
  videoProjectId: string | null;
  selectedShotId: string | null;
  selectedAssetId: string | null;
  onRouteTargetChange: (target: {
    videoProjectId: string | null;
    selectedShotId: string | null;
    selectedNodeType: VideoNodeType | null;
    selectedAssetId: string | null;
  }) => void;
}

export function VideoStudioPanel({
  videoProjectId,
  selectedShotId,
  selectedAssetId,
  onRouteTargetChange,
}: VideoStudioPanelProps): ReactElement {
  const [projects, setProjects] = useState<VideoProject[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadProjects = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setProjects(await listVideoProjects());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Video Studio projects.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!videoProjectId) void loadProjects();
  }, [loadProjects, videoProjectId]);

  const focusProject = useCallback(
    (id: string | null) => {
      onRouteTargetChange({ videoProjectId: id, selectedShotId: null, selectedNodeType: null, selectedAssetId: null });
    },
    [onRouteTargetChange],
  );

  if (videoProjectId) {
    return (
      <OpenedVideoStudioPanel
        key={videoProjectId}
        videoProjectId={videoProjectId}
        selectedShotId={selectedShotId}
        selectedAssetId={selectedAssetId}
        onSwitchProject={() => focusProject(null)}
        onRouteTargetChange={onRouteTargetChange}
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border px-5 py-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Video className="size-4" />
            Video Studio
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            Pick a restored Studio project in this right-side canvas.
          </p>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-5">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Recent videos</h3>
          <Button type="button" variant="ghost" size="sm" onClick={() => void loadProjects()} disabled={loading}>
            <RefreshCcw className={cn("size-3.5", loading && "animate-spin")} />
            Refresh
          </Button>
        </div>

        {error && <div className="rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm">{error}</div>}

        {loading && projects.length === 0 ? (
          <div className="flex min-h-40 items-center justify-center text-sm text-muted-foreground">
            <Loader2 className="mr-2 size-4 animate-spin" />
            Loading Video Studio projects…
          </div>
        ) : projects.length === 0 ? (
          <div className="flex min-h-52 flex-col items-center justify-center rounded-lg border border-dashed border-border bg-muted/30 p-6 text-center">
            <Video className="size-8 text-muted-foreground" />
            <h3 className="mt-3 text-sm font-semibold">No Video Studio projects yet</h3>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              Video Studio projects can be opened here once they exist.
            </p>
          </div>
        ) : (
          <div className="grid gap-2">
            {projects.map((project) => (
              <button
                key={project.id}
                type="button"
                onClick={() => focusProject(project.id)}
                className="group rounded-lg border border-border bg-card p-3 text-left transition-colors hover:border-foreground/30 hover:bg-muted/40"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-foreground">{project.title}</div>
                    <div className="mt-1 text-xs text-muted-foreground">
                      {project.platform.replaceAll("_", " ")} · {project.aspectRatio} · {project.durationTargetSeconds}s
                    </div>
                  </div>
                  <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
                    {project.status}
                  </span>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type PanelSurface = "studio" | "viewer";

function OpenedVideoStudioPanel({
  videoProjectId,
  selectedShotId,
  selectedAssetId,
  onSwitchProject,
  onRouteTargetChange,
}: {
  videoProjectId: string;
  selectedShotId: string | null;
  selectedAssetId: string | null;
  onSwitchProject: () => void;
  onRouteTargetChange: VideoStudioPanelProps["onRouteTargetChange"];
}): ReactElement {
  const [surface, setSurface] = useState<PanelSurface>(selectedAssetId ? "viewer" : "studio");
  const [viewerBundle, setViewerBundle] = useState<VideoStudioProjectBundle | null>(null);
  const [switchingProject, setSwitchingProject] = useState(false);
  const flush = useVideoStudioStore((s) => s.flush);
  const handleSwitchProject = useCallback(async () => {
    setSwitchingProject(true);
    try {
      await flush();
      onSwitchProject();
    } catch {
      toast.error("Save or resolve the canvas conflict before switching projects.");
    } finally {
      setSwitchingProject(false);
    }
  }, [flush, onSwitchProject]);

  return (
    <Tabs
      value={surface}
      onValueChange={(value) => setSurface(value as PanelSurface)}
      className="h-full min-h-0 gap-0 bg-background"
      aria-label="Agent Canvas views"
    >
      <header className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-border px-2 py-1.5 sm:flex-nowrap">
        <div className="mr-auto flex min-w-0 items-center gap-2 px-1 text-xs font-medium text-muted-foreground">
          <Video className="size-3.5 shrink-0" />
          <span className="truncate">Agent Canvas</span>
        </div>
        <TabsList className="order-3 h-8 w-full sm:order-none sm:w-auto" aria-label="Agent Canvas workspace views">
          <TabsTrigger value="studio" className="text-xs">
            <Video className="size-3.5" />
            Build
          </TabsTrigger>
          <TabsTrigger value="viewer" className="text-xs">
            <Eye className="size-3.5" />
            Review
          </TabsTrigger>
        </TabsList>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void handleSwitchProject()}
            disabled={switchingProject}
            className="h-7 px-2"
          >
            {switchingProject ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Change video project
          </Button>
          <Button asChild variant="ghost" size="icon-sm" className="size-7">
            <a
              href={`/video-studio/${encodeURIComponent(videoProjectId)}`}
              target="_blank"
              rel="noreferrer"
              aria-label="Open Video Studio in browser"
              title="Open in browser"
            >
              <ExternalLink className="size-3.5" />
            </a>
          </Button>
        </div>
      </header>

      <TabsContent value="studio" forceMount className="min-h-0 overflow-hidden data-[state=inactive]:hidden">
        <VideoStudioEmbeddedWorkspace
          projectId={videoProjectId}
          selectedShotId={selectedShotId}
          selectedAssetId={selectedAssetId}
          active={surface === "studio"}
          onProjectBundleChange={setViewerBundle}
          onViewerTargetChange={({ selectedShotId: shotId, selectedNodeType, selectedAssetId: assetId }) =>
            onRouteTargetChange({
              videoProjectId,
              selectedShotId: shotId,
              selectedNodeType,
              selectedAssetId: assetId,
            })
          }
        />
      </TabsContent>
      <TabsContent value="viewer" forceMount className="min-h-0 overflow-hidden data-[state=inactive]:hidden">
        <FocusedVideoViewer
          videoProjectId={videoProjectId}
          selectedShotId={selectedShotId}
          selectedAssetId={selectedAssetId}
          project={viewerBundle?.project ?? null}
          assets={viewerBundle?.assets ?? []}
          onOpenStudio={() => setSurface("studio")}
        />
      </TabsContent>
      <VideoStudioRouteSelectionBridge
        videoProjectId={videoProjectId}
        selectedShotId={selectedShotId}
        selectedAssetId={selectedAssetId}
        onRouteTargetChange={onRouteTargetChange}
      />
    </Tabs>
  );
}

function FocusedVideoViewer({
  videoProjectId,
  selectedShotId,
  selectedAssetId,
  project,
  assets,
  onOpenStudio,
}: {
  videoProjectId: string;
  selectedShotId: string | null;
  selectedAssetId: string | null;
  project: VideoProject | null;
  assets: readonly VideoAsset[];
  onOpenStudio: () => void;
}): ReactElement {
  const selectedNodeId = useVideoStudioStore((s) => selectedShotId ?? s.selectedNodeId);
  const selectedNode = useVideoStudioStore((s) =>
    selectedNodeId ? (s.nodes.find((node) => node.id === selectedNodeId) ?? null) : null,
  );
  const generation = useVideoStudioStore((s) => (selectedNodeId ? s.generationByNode[selectedNodeId] : undefined));
  const exportJob = useVideoStudioStore((s) => s.exportJob);
  const nodes = useVideoStudioStore((s) => s.nodes);
  const edges = useVideoStudioStore((s) => s.edges);
  const finalExportAssetId = useVideoStudioStore((s) => s.finalExportAssetId);
  const scenes = useMemo(() => takesByScene({ nodes, edges, assets }), [assets, edges, nodes]);
  const target = resolveFocusedViewerTarget({
    selectedShotId,
    selectedAssetId,
    selectedNodeId,
    selectedNodeResultAssetId: generation?.resultAssetId ?? null,
    finalExportAssetId,
    scenes,
  });
  const assetId = target.assetId;
  const isImage = selectedNode?.nodeType === "image_input" || selectedNode?.nodeType === "image_generation";
  const status = target.kind === "final" ? "ready" : (generation?.status ?? (assetId ? "ready" : "not generated"));
  const playerClips = useMemo(
    () =>
      assets
        .filter((asset) => asset.kind === "generated_clip")
        .map((asset) => ({
          id: asset.id,
          url: videoAssetUrl(videoProjectId, asset.id),
          label: typeof asset.metadata.label === "string" ? asset.metadata.label : undefined,
        })),
    [assets, videoProjectId],
  );
  const shotNodes = nodes.filter((node) => node.nodeType === "video_generation");
  const shotIndex = target.shotId ? shotNodes.findIndex((node) => node.id === target.shotId) : -1;
  const shotLabel = target.kind === "final" ? "Final cut" : shotIndex >= 0 ? `Shot ${shotIndex + 1}` : "Selected shot";
  const focusedScene = target.shotId ? scenes.find((scene) => scene.sceneNodeId === target.shotId) : null;
  const newestFirstTakeIndex = assetId ? (focusedScene?.takes.findIndex((take) => take.id === assetId) ?? -1) : -1;
  const takeLabel =
    target.kind === "final"
      ? "Assembled sequence"
      : newestFirstTakeIndex >= 0 && focusedScene
        ? `Take ${focusedScene.takes.length - newestFirstTakeIndex}`
        : assetId
          ? "Selected take"
          : "None";
  const focusedAsset = assetId ? (assets.find((asset) => asset.id === assetId) ?? null) : null;
  const durationLabel =
    focusedAsset?.durationSeconds == null || !Number.isFinite(Number(focusedAsset.durationSeconds))
      ? null
      : `${Number(focusedAsset.durationSeconds)}s`;
  const focusedJob = target.kind === "final" ? exportJob : generation;
  const costLabel =
    focusedJob?.costUsd == null
      ? assetId && (target.kind === "final" || focusedJob?.status === "completed")
        ? "Cost unavailable"
        : null
      : new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: "USD",
          minimumFractionDigits: 2,
          maximumFractionDigits: 4,
        }).format(focusedJob.costUsd);

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto bg-muted/20 p-3 lg:grid lg:grid-cols-3 lg:overflow-hidden">
      <section
        aria-label="Focused video preview"
        className="flex min-h-64 min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-background lg:col-span-2 lg:min-h-0"
      >
        {assetId ? (
          isImage ? (
            <div className="flex h-full min-h-64 items-center justify-center bg-muted/30 p-4">
              <img
                src={videoAssetUrl(videoProjectId, assetId)}
                alt="Selected Video Studio frame"
                className="max-h-full max-w-full rounded-md object-contain"
              />
            </div>
          ) : (
            <VideoPlayer
              projectId={videoProjectId}
              clips={playerClips}
              scenes={scenes}
              selectedClipId={target.kind === "shot" ? assetId : null}
              finalVideoUrl={target.kind === "final" ? videoAssetUrl(videoProjectId, assetId) : null}
              mode={target.kind === "final" ? "final" : "clip"}
              className="h-full rounded-none border-0"
            />
          )
        ) : (
          <div className="flex h-full min-h-64 flex-col items-center justify-center p-6 text-center">
            <Eye className="size-8 text-muted-foreground" />
            <h3 className="mt-3 text-sm font-semibold text-foreground">No generated take selected</h3>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              Select a generated shot in Studio, or ask the agent to create and target one.
            </p>
            <Button type="button" variant="outline" size="sm" className="mt-4" onClick={onOpenStudio}>
              Open Studio
            </Button>
          </div>
        )}
      </section>

      <aside className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-background p-3 lg:min-h-0 lg:overflow-y-auto">
        <div>
          <div className="flex items-center gap-2">
            <span className="size-2 rounded-full bg-success" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">Agent context</h2>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Chat messages use this project, shot, and take until you select another canvas node.
          </p>
        </div>
        <dl className="grid gap-3 border-y border-border py-3 text-xs">
          <div className="min-w-0">
            <dt className="text-muted-foreground">Project</dt>
            <dd className="mt-0.5 truncate text-foreground" title={videoProjectId}>
              {project?.title ?? "Video project"}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">Shot</dt>
            <dd className="mt-0.5 truncate text-foreground" title={target.shotId ?? undefined}>
              {shotLabel}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="text-muted-foreground">Take</dt>
            <dd className="mt-0.5 truncate text-foreground" title={assetId ?? undefined}>
              {takeLabel}
            </dd>
          </div>
          {durationLabel ? (
            <div className="min-w-0">
              <dt className="text-muted-foreground">Duration</dt>
              <dd className="mt-0.5 text-foreground">{durationLabel}</dd>
            </div>
          ) : null}
          <div className="min-w-0">
            <dt className="text-muted-foreground">Status</dt>
            <dd className="mt-0.5 capitalize text-foreground">{status}</dd>
          </div>
          {costLabel ? (
            <div className="min-w-0">
              <dt className="text-muted-foreground">Provider cost</dt>
              <dd className="mt-0.5 text-foreground">{costLabel}</dd>
            </div>
          ) : null}
        </dl>
        <Button type="button" variant="outline" size="sm" onClick={onOpenStudio}>
          Edit in Studio
        </Button>
      </aside>
    </div>
  );
}

function VideoStudioRouteSelectionBridge({
  videoProjectId,
  selectedShotId,
  selectedAssetId,
  onRouteTargetChange,
}: {
  videoProjectId: string;
  selectedShotId: string | null;
  selectedAssetId: string | null;
  onRouteTargetChange: VideoStudioPanelProps["onRouteTargetChange"];
}): null {
  const hydratedProjectId = useVideoStudioStore((s) => s.projectId);
  const selectedNodeId = useVideoStudioStore((s) => s.selectedNodeId);
  const selectedShotExists = useVideoStudioStore((s) =>
    selectedShotId ? s.nodes.some((node) => node.id === selectedShotId) : false,
  );
  const selectedNodeAssetId = useVideoStudioStore((s) =>
    s.selectedNodeId ? (s.generationByNode[s.selectedNodeId]?.resultAssetId ?? null) : null,
  );
  const selectedNodeType = useVideoStudioStore((s) =>
    s.selectedNodeId ? (s.nodes.find((node) => node.id === s.selectedNodeId)?.nodeType ?? null) : null,
  );
  const lastRouteShotIdRef = useRef<string | null>(null);
  const observedRouteShotSelectionRef = useRef(false);

  useEffect(() => {
    if (lastRouteShotIdRef.current !== selectedShotId) {
      lastRouteShotIdRef.current = selectedShotId;
      observedRouteShotSelectionRef.current = false;
    }
    if (selectedShotId && selectedNodeId === selectedShotId) {
      observedRouteShotSelectionRef.current = true;
    }
  }, [selectedNodeId, selectedShotId]);

  useEffect(() => {
    if (hydratedProjectId !== videoProjectId) return;
    // A route change is an inbound selection command. Do not write the old
    // canvas selection back over it while the embedded workspace is waiting
    // for React Flow to apply the new shot on its reveal frames.
    if (selectedShotId && selectedShotExists && !observedRouteShotSelectionRef.current) {
      return;
    }
    // Preserve an explicit take while its shot remains selected. It may be an
    // older draft chosen in the player rather than the node's newest result.
    const nextAssetId = selectedShotId === selectedNodeId && selectedAssetId ? selectedAssetId : selectedNodeAssetId;
    if (selectedShotId === selectedNodeId && selectedAssetId === nextAssetId) return;
    onRouteTargetChange({
      videoProjectId,
      selectedShotId: selectedNodeId,
      selectedNodeType: selectedNodeId ? selectedNodeType : null,
      selectedAssetId: nextAssetId,
    });
  }, [
    hydratedProjectId,
    onRouteTargetChange,
    selectedAssetId,
    selectedNodeAssetId,
    selectedNodeId,
    selectedNodeType,
    selectedShotId,
    selectedShotExists,
    videoProjectId,
  ]);

  return null;
}
