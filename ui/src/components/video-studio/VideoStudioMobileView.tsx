import type { VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import { type ComponentType, type ReactNode, useMemo, useState } from "react";
import { type VideoAsset, type VideoGraphNode, type VideoNodeType, videoAssetUrl } from "../../api/video-studio";
import { normalizeVideoDurationSeconds } from "../../lib/video-duration-settings";
import { getVideoStudioModelOption, IMAGE_GEN_MODELS } from "../../lib/video-models";
import { type NodeGenerationStatus, useVideoStudioStore } from "../../stores/video-studio-store";
import { ClipSequenceIcon, ImageGenerationIcon, ImageInputIcon, TextInputIcon, VideoGenerationIcon } from "../icons";
import { Badge, type badgeVariants } from "../ui/badge";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { cn } from "../ui/cn";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../ui/tabs";

type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>["variant"]>;

import { takesByScene } from "./scene-versions";
import { VideoPlayer, type VideoPlayerClip } from "./VideoPlayer";

export interface VideoStudioMobileViewProps {
  projectId: string;
  finalVideoUrl?: string | null;
  assets?: readonly VideoAsset[];
  title?: string;
  platform?: string;
  durationSeconds?: number;
  handoffFromAgent?: boolean;
  handoffShotCount?: number;
  handoffReadyClipCount?: number;
  handoffSequenceSelected?: boolean;
  handoffShotSelected?: boolean;
  onSelectHandoffSequence?: (() => void) | undefined;
  onSelectHandoffShot?: (() => void) | undefined;
  onOpenAgentStoryboard?: (() => void) | undefined;
  onRun?: ((nodeId: string) => void) | undefined;
  inspector?: ReactNode;
  headerAction?: ReactNode;
  embedded?: boolean;
  className?: string;
}

const NODE_META: Record<VideoNodeType, { title: string; Icon: React.ComponentType<{ className?: string }> }> = {
  text_input: { title: "Text input", Icon: TextInputIcon },
  image_input: { title: "Image input", Icon: ImageInputIcon },
  image_generation: { title: "Image generation", Icon: ImageGenerationIcon },
  video_generation: { title: "Video generation", Icon: VideoGenerationIcon },
  clip_sequence: { title: "Clip sequence", Icon: ClipSequenceIcon },
};

const STATUS_LABEL: Record<NodeGenerationStatus, string> = {
  pending: "Idle",
  queued: "Queued",
  running: "Running",
  polling: "Running",
  completed: "Ready",
  failed: "Failed",
  cancelled: "Cancelled",
  ambiguous: "Needs review",
  expired: "Expired",
};

const STATUS_VARIANT: Record<NodeGenerationStatus, BadgeVariant> = {
  pending: "neutral",
  queued: "info",
  running: "info",
  polling: "info",
  completed: "success",
  failed: "destructive",
  cancelled: "neutral",
  ambiguous: "destructive",
  expired: "destructive",
};

const RUNNING_STATUSES: ReadonlySet<NodeGenerationStatus> = new Set(["queued", "running", "polling"]);

export function VideoStudioMobileView({
  projectId,
  finalVideoUrl = null,
  assets = [],
  title,
  platform,
  durationSeconds,
  handoffFromAgent = false,
  handoffShotCount = 0,
  handoffReadyClipCount = 0,
  handoffSequenceSelected = false,
  handoffShotSelected = false,
  onSelectHandoffSequence,
  onSelectHandoffShot,
  onOpenAgentStoryboard,
  onRun,
  inspector,
  headerAction,
  embedded = false,
  className,
}: VideoStudioMobileViewProps) {
  const nodes = useVideoStudioStore((s) => s.nodes);
  const edges = useVideoStudioStore((s) => s.edges);
  const generationByNode = useVideoStudioStore((s) => s.generationByNode);
  const selectedNodeId = useVideoStudioStore((s) => s.selectedNodeId);
  const selectNode = useVideoStudioStore((s) => s.selectNode);
  const cancelNodeJob = useVideoStudioStore((s) => s.cancelNodeJob);
  const [previewMode, setPreviewMode] = useState<"clip" | "final">(finalVideoUrl ? "final" : "clip");
  const [surface, setSurface] = useState<"nodes" | "inspector">("nodes");
  const [pendingRunNodeId, setPendingRunNodeId] = useState<string | null>(null);

  const clips = useMemo<VideoPlayerClip[]>(() => {
    return assets
      .filter((a) => a.kind === "generated_clip")
      .map((a) => ({
        id: a.id,
        url: videoAssetUrl(projectId, a.id),
        label: typeof a.metadata?.label === "string" ? (a.metadata.label as string) : undefined,
      }));
  }, [assets, projectId]);

  const scenes = useMemo(() => takesByScene({ nodes, edges, assets }), [nodes, edges, assets]);

  const selectedClipId = useMemo(() => {
    if (!selectedNodeId) return clips[0]?.id ?? null;
    const node = nodes.find((n) => n.id === selectedNodeId);
    if (!node || node.nodeType !== "video_generation") return clips[0]?.id ?? null;
    const resultAssetId = generationByNode[node.id]?.resultAssetId;
    return resultAssetId ?? clips[0]?.id ?? null;
  }, [selectedNodeId, nodes, generationByNode, clips]);
  const pendingRunNode = pendingRunNodeId ? (nodes.find((node) => node.id === pendingRunNodeId) ?? null) : null;
  const runConfirmation = pendingRunNode ? generationConfirmation(pendingRunNode, edges) : null;

  return (
    <div
      className={cn(
        "flex w-full flex-col overflow-hidden bg-surface",
        embedded ? "h-full min-h-0" : "h-screen",
        className,
      )}
    >
      {title && (
        <header className="sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-border bg-white px-3 py-2.5">
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold text-text-primary">{title}</h1>
            {(platform || durationSeconds != null) && (
              <p className="truncate text-[11px] text-text-muted">
                {platform ? platform.replace(/_/g, " ") : ""}
                {platform && durationSeconds != null ? " · " : ""}
                {durationSeconds != null ? `${durationSeconds}s` : ""}
              </p>
            )}
          </div>
          {headerAction}
        </header>
      )}

      <div className="sticky top-[44px] z-10 border-b border-border bg-surface px-3 py-2 shadow-sm">
        <VideoPlayer
          clips={clips}
          scenes={scenes}
          projectId={projectId}
          selectedClipId={selectedClipId}
          finalVideoUrl={finalVideoUrl}
          mode={previewMode === "final" && finalVideoUrl ? "final" : "clip"}
          onSelectClip={(clipId) => {
            const owner = nodes.find((n) => generationByNode[n.id]?.resultAssetId === clipId);
            if (owner) selectNode(owner.id);
            setPreviewMode("clip");
          }}
          {...(finalVideoUrl ? { onSelectFinal: () => setPreviewMode("final") } : {})}
        />
      </div>

      <div
        role="note"
        aria-live="polite"
        className="mx-3 mt-3 flex flex-col items-start gap-2 rounded-lg border border-border bg-white px-3 py-2 text-[11px] text-text-secondary"
      >
        {handoffFromAgent && (
          <div className="flex w-full items-center gap-2 border-b border-border pb-2">
            <VideoGenerationIcon className="size-4 shrink-0 text-accent" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium text-text-primary">Agent-created sequence loaded</p>
              <p className="truncate text-text-muted">
                {handoffReadyClipCount}/{handoffShotCount} clips ready ·{" "}
                {handoffShotSelected ? "shot selected" : handoffSequenceSelected ? "sequence selected" : "canvas ready"}
              </p>
            </div>
            {onSelectHandoffShot && !handoffShotSelected ? (
              <button
                type="button"
                onClick={onSelectHandoffShot}
                className="shrink-0 rounded-md border border-border bg-white px-2 py-1 font-medium text-text-secondary"
              >
                Review shot
              </button>
            ) : null}
            {onSelectHandoffSequence && !handoffSequenceSelected ? (
              <button
                type="button"
                onClick={onSelectHandoffSequence}
                className="shrink-0 rounded-md border border-border bg-white px-2 py-1 font-medium text-text-secondary"
              >
                Sequence
              </button>
            ) : null}
          </div>
        )}
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="rounded-full bg-accent-muted px-1.5 py-0.5 text-[10px] font-medium text-accent">
              Mobile view
            </span>
            <span className="truncate">Focused controls for smaller screens.</span>
          </div>
          {onOpenAgentStoryboard ? (
            <Button size="sm" variant="secondary" onClick={onOpenAgentStoryboard}>
              AI Storyboard
            </Button>
          ) : null}
        </div>
      </div>

      <Tabs
        value={surface}
        onValueChange={(value) => setSurface(value as "nodes" | "inspector")}
        className="min-h-0 flex-1 gap-0"
      >
        <TabsList
          aria-label="Compact Video Studio surfaces"
          className="mx-3 mt-3 grid h-auto w-auto grid-cols-2 bg-white"
        >
          <TabsTrigger value="nodes" className="min-h-8 text-xs">
            Nodes & actions
          </TabsTrigger>
          <TabsTrigger value="inspector" className="min-h-8 text-xs">
            Production & inspector
          </TabsTrigger>
        </TabsList>

        <TabsContent value="inspector" className="min-h-0 flex-1 overflow-y-auto px-3 pb-3 pt-2">
          {inspector ?? (
            <p className="rounded-lg border border-border bg-white px-3 py-4 text-xs text-text-muted">
              Select a node to inspect its settings.
            </p>
          )}
        </TabsContent>

        <TabsContent value="nodes" className="min-h-0 flex-1 overflow-hidden">
          <ol className="flex h-full flex-col gap-2 overflow-y-auto overflow-x-hidden px-3 pb-3 pt-2">
            {nodes.map((n) => {
              const meta = NODE_META[n.nodeType];
              const gen = generationByNode[n.id];
              const status: NodeGenerationStatus = gen?.status ?? "pending";
              const isRunning = RUNNING_STATUSES.has(status);
              const isCompleted = status === "completed";
              const isFailed = status === "failed";
              const hasIssue = isFailed || status === "expired";
              const isSelected = n.id === selectedNodeId;
              const resultAssetId = gen?.resultAssetId ?? null;
              const isGeneration = n.nodeType === "image_generation" || n.nodeType === "video_generation";
              const titleLabel = nodeTitle(n, meta);
              const subtitleLabel = nodeSubtitleWithType(n, meta);
              return (
                <li key={n.id} className="rounded-lg border border-border bg-white">
                  <button
                    type="button"
                    onClick={() => selectNode(isSelected ? null : n.id)}
                    className={cn(
                      "flex w-full flex-col gap-1 rounded-lg px-3 py-2 text-left transition-colors",
                      isSelected ? "bg-accent-muted shadow-hover" : "bg-white",
                    )}
                    aria-pressed={isSelected}
                  >
                    <div className="flex w-full items-center gap-2.5">
                      <meta.Icon className="size-4 shrink-0 text-text-secondary" />
                      <div className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-medium text-text-primary">{titleLabel}</span>
                        <span className="truncate text-[11px] text-text-muted">{subtitleLabel}</span>
                      </div>
                      {isCompleted && resultAssetId && n.nodeType === "video_generation" && (
                        <video
                          src={videoAssetUrl(projectId, resultAssetId)}
                          muted
                          loop
                          playsInline
                          preload="metadata"
                          className="aspect-video h-10 shrink-0 rounded bg-black object-cover"
                        />
                      )}
                      {isCompleted && resultAssetId && n.nodeType === "image_generation" && (
                        <img
                          src={videoAssetUrl(projectId, resultAssetId)}
                          alt="Generated result"
                          className="aspect-video h-10 shrink-0 rounded object-cover"
                        />
                      )}
                      {isRunning ? (
                        <Loader2 className="size-3 animate-spin text-accent" aria-label="Generating" />
                      ) : (
                        <Badge variant={STATUS_VARIANT[status]}>{STATUS_LABEL[status]}</Badge>
                      )}
                    </div>
                    {hasIssue && gen?.error && (
                      <p className="line-clamp-2 break-words pl-6 text-[11px] leading-snug text-error">{gen.error}</p>
                    )}
                  </button>
                  {isGeneration && onRun ? (
                    <div className="flex justify-end border-t border-border px-3 py-2">
                      {isRunning ? (
                        <Button size="sm" variant="secondary" onClick={() => void cancelNodeJob(n.id)}>
                          Cancel generation
                        </Button>
                      ) : status === "ambiguous" ? (
                        <p className="text-xs text-error">Retry blocked to prevent a duplicate provider charge.</p>
                      ) : (
                        <Button size="sm" onClick={() => setPendingRunNodeId(n.id)}>
                          {hasIssue ? "Retry generation" : isCompleted ? "Generate again" : "Generate"}
                        </Button>
                      )}
                    </div>
                  ) : null}
                </li>
              );
            })}
            {nodes.length === 0 && (
              <li className="rounded-lg border border-dashed border-border bg-white px-3 py-6 text-center text-[11px] text-text-muted">
                This project is empty. Use AI Storyboard to build the first draft.
              </li>
            )}
          </ol>
        </TabsContent>
      </Tabs>
      <ConfirmDialog
        open={pendingRunNodeId !== null}
        onOpenChange={(open) => {
          if (!open) setPendingRunNodeId(null);
        }}
        title={runConfirmation?.title ?? "Generate?"}
        description={runConfirmation?.description}
        confirmLabel={runConfirmation?.confirmLabel ?? "Generate"}
        onConfirm={() => {
          if (pendingRunNodeId) onRun?.(pendingRunNodeId);
          setPendingRunNodeId(null);
        }}
      />
    </div>
  );
}

function generationConfirmation(
  node: VideoGraphNode,
  edges: readonly { targetNodeId: string; targetHandle: string }[],
) {
  const cfg = node.config as Record<string, unknown>;
  const connectedInputs = edges
    .filter((edge) => edge.targetNodeId === node.id)
    .map((edge) => edge.targetHandle.replaceAll("_", " "));
  if (node.nodeType === "video_generation") {
    const model = getVideoStudioModelOption(typeof cfg.model === "string" ? cfg.model : "");
    const seconds = normalizeVideoDurationSeconds(cfg.seconds, model.value);
    const inputs =
      connectedInputs.join(" + ") || (typeof cfg.prompt === "string" && cfg.prompt ? "saved prompt" : "none");
    return {
      title: "Generate this video clip?",
      confirmLabel: "Generate clip",
      description: `Model: ${model.label}. Duration: ${seconds} seconds. Inputs: ${inputs}. Cost estimate: ${model.estimatedCostLevel}; exact provider price is unavailable. Confirming may spend provider credits.`,
    };
  }
  const configuredModel = typeof cfg.model === "string" ? cfg.model : "";
  const modelLabel =
    IMAGE_GEN_MODELS.find((option) => option.value === configuredModel)?.label ?? (configuredModel || "Default");
  return {
    title: "Generate this image?",
    confirmLabel: "Generate image",
    description: `Model: ${modelLabel}. Inputs: ${connectedInputs.join(" + ") || (typeof cfg.prompt === "string" ? "saved prompt" : "none")}. Exact provider price is unavailable. Confirming may spend provider credits.`,
  };
}

function nodeTitle(node: VideoGraphNode, meta: { title: string; Icon: ComponentType<{ className?: string }> }): string {
  const title = typeof node.config.title === "string" ? node.config.title.trim() : "";
  return title || meta.title;
}

function nodeSubtitleWithType(
  node: VideoGraphNode,
  meta: { title: string; Icon: ComponentType<{ className?: string }> },
): string {
  const title = typeof node.config.title === "string" ? node.config.title.trim() : "";
  const subtitle = nodeSubtitle(node.nodeType, node.config);
  return title ? `${meta.title} · ${subtitle}` : subtitle;
}

function nodeSubtitle(nodeType: VideoNodeType, config: Record<string, unknown>): string {
  switch (nodeType) {
    case "text_input":
      return typeof config.prompt === "string" && config.prompt ? truncate(config.prompt, 60) : "No prompt yet";
    case "image_input":
      return typeof config.assetLabel === "string" && config.assetLabel ? config.assetLabel : "No image attached";
    case "image_generation":
      return typeof config.model === "string" ? config.model : "Generate an image";
    case "video_generation":
      return typeof config.model === "string" ? config.model : "Generate a clip";
    case "clip_sequence": {
      const clips = Array.isArray(config.clipAssetIds) ? config.clipAssetIds.length : 0;
      if (clips === 0) return "No clips yet";
      return `${clips} ${clips === 1 ? "clip" : "clips"} in sequence`;
    }
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
