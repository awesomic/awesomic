import { type Node, type NodeProps, Position } from "@xyflow/react";
import { X } from "lucide-react";
import { memo, useState } from "react";
import { videoAssetUrl } from "../../../api/video-studio";
import { IMAGE_GEN_MODELS } from "../../../lib/video-models";
import { VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE } from "../../../lib/video-studio-navigation";
import { useNodeGeneration, useVideoStudioStore } from "../../../stores/video-studio-store";
import { ImageGenerationIcon, SparklesIcon } from "../../icons";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { imageGenerationMode, imageGenerationRunBlocker } from "./mode-from-inputs";
import { NodeCard } from "./NodeCard";

export interface ImageGenerationNodeData {
  projectId: string;
  title?: string;
  model?: string;
  /** Edges from the canvas tell us which handles are wired. */
  hasPrompt: boolean;
  hasEmbeddedPrompt: boolean;
  hasReference: boolean;
  outputConnected: boolean;
  onRun?: () => void;
  // Index signature required by @xyflow/react's `Node<TData>` constraint.
  [key: string]: unknown;
}

type ImageGenerationNodeKind = Node<ImageGenerationNodeData, "image_generation">;

const MODE_LABEL = {
  "text-to-image": "Text → Image",
  "image-to-image": "Image → Image",
} as const;

function ImageGenerationNodeImpl({ id, data: d, selected }: NodeProps<ImageGenerationNodeKind>) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const gen = useNodeGeneration(id);
  const cancelNodeJob = useVideoStudioStore((s) => s.cancelNodeJob);
  const running = gen.status === "queued" || gen.status === "running" || gen.status === "polling";
  const ambiguous = gen.status === "ambiguous";
  const failed = gen.status === "failed";
  const expired = gen.status === "expired";
  const retryableIssue = failed || expired;
  const blocker = imageGenerationRunBlocker({
    hasPrompt: d.hasPrompt,
    hasReference: d.hasReference,
    hasEmbeddedPrompt: d.hasEmbeddedPrompt,
  });
  const mode = imageGenerationMode({ hasPrompt: d.hasPrompt, hasReference: d.hasReference });
  const disabledReason = ambiguous
    ? "Provider submission status is unknown. Automatic retry is blocked to prevent a duplicate charge."
    : running
      ? "Generation in progress…"
      : blocker;
  const promptLabel = d.hasPrompt
    ? "Prompt input connected"
    : d.hasEmbeddedPrompt
      ? "Prompt saved on node"
      : "Prompt input (required)";
  const modelLabel = IMAGE_GEN_MODELS.find((option) => option.value === (d.model ?? ""))?.label ?? d.model ?? "Default";
  const inputSummary = [d.hasPrompt || d.hasEmbeddedPrompt ? "prompt" : null, d.hasReference ? "reference image" : null]
    .filter(Boolean)
    .join(" + ");
  const requestRun = () => setConfirmOpen(true);

  return (
    <NodeCard
      Icon={ImageGenerationIcon}
      title={d.title || "Image generation"}
      mode={MODE_LABEL[mode]}
      selected={selected}
      running={running}
      error={gen.error ?? (retryableIssue ? "Generation did not complete." : null)}
      onRetry={retryableIssue ? requestRun : undefined}
      targets={[
        { id: "prompt", position: Position.Left, connected: d.hasPrompt, label: promptLabel },
        { id: "reference", position: Position.Top, connected: d.hasReference, label: "Reference image (optional)" },
      ]}
      sources={[{ id: "out", position: Position.Right, connected: d.outputConnected, label: "Image output" }]}
    >
      {gen.status === "completed" && gen.resultAssetId ? (
        <figure className="overflow-hidden rounded-md border border-border bg-surface">
          <img
            src={videoAssetUrl(d.projectId, gen.resultAssetId)}
            alt="Generated result"
            className="block aspect-video w-full object-cover"
          />
        </figure>
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md border border-dashed border-border bg-surface text-[11px] text-text-muted">
          {running ? "Generating…" : d.hasEmbeddedPrompt || d.hasPrompt ? "Prompt ready, no image yet" : "No image yet"}
        </div>
      )}
      {!running && d.hasEmbeddedPrompt && !d.hasPrompt && !disabledReason ? (
        <p className="text-[11px] text-text-secondary">Storyboard prompt saved on this node.</p>
      ) : null}
      {gen.status === "completed" ? (
        <p className="text-xs text-text-secondary">
          Rendered with {gen.model || modelLabel} · Actual cost{" "}
          {gen.costUsd == null ? "unavailable" : `$${gen.costUsd.toFixed(4)}`}
        </p>
      ) : null}
      {!running ? (
        <p className="text-xs text-text-muted">Run may spend provider credits; exact price is unavailable.</p>
      ) : null}

      {running ? (
        <Button size="sm" variant="secondary" onClick={() => void cancelNodeJob(id)} className="nodrag w-full">
          <X className="size-3.5" />
          Cancel
        </Button>
      ) : (
        <Button
          size="sm"
          disabled={Boolean(disabledReason)}
          title={disabledReason ?? undefined}
          onClick={requestRun}
          {...{ [VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE]: id }}
          className="nodrag w-full"
        >
          <SparklesIcon className="size-3.5" />
          Run
        </Button>
      )}
      {disabledReason && !running && <p className="text-[11px] text-text-muted">{disabledReason}</p>}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Generate this image?"
        description={`Model: ${modelLabel}. Inputs: ${inputSummary || "none"}. Exact provider price is unavailable. Confirming may spend provider credits.`}
        confirmLabel="Generate image"
        onConfirm={() => d.onRun?.()}
      />
    </NodeCard>
  );
}

export const ImageGenerationNode = memo(ImageGenerationNodeImpl);
