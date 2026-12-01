import { Handle, type Node, type NodeProps, Position } from "@xyflow/react";
import { X } from "lucide-react";
import { memo, useState } from "react";
import { videoAssetUrl } from "../../../api/video-studio";
import { normalizeVideoDurationSeconds, videoDurationBoundsForModel } from "../../../lib/video-duration-settings";
import { getVideoStudioModelOption } from "../../../lib/video-models";
import { VIDEO_STUDIO_RUN_TRIGGER_ATTRIBUTE } from "../../../lib/video-studio-navigation";
import { useNodeGeneration, useVideoStudioStore } from "../../../stores/video-studio-store";
import { SparklesIcon, VideoGenerationIcon } from "../../icons";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/ConfirmDialog";
import { cn } from "../../ui/cn";
import { HoverPreviewVideo } from "../HoverPreviewVideo";
import { isVideoInputSlotSupported, videoGenerationMode, videoGenerationRunBlocker } from "./mode-from-inputs";
import { NodeCard } from "./NodeCard";

export interface VideoGenerationNodeData {
  projectId: string;
  title?: string;
  model?: string;
  seconds?: number;
  hasPrompt: boolean;
  hasEmbeddedPrompt?: boolean;
  hasFirstFrame: boolean;
  hasLastFrame: boolean;
  hasReference: boolean;
  outputConnected: boolean;
  onRun?: () => void;
  onConfigChange?: (patch: Record<string, unknown>) => void;
  // Index signature required by @xyflow/react's `Node<TData>` constraint.
  [key: string]: unknown;
}

type VideoGenerationNodeKind = Node<VideoGenerationNodeData, "video_generation">;

const MODE_LABEL = {
  "text-to-video": "Text → Video",
  "image-to-video": "Image → Video",
  "keyframed-video": "Keyframed Video",
  "reference-guided-video": "Reference Guided",
} as const;

const CHECKPOINT_SLOTS = [
  {
    id: "first_frame",
    label: "First keyframe",
    shortLabel: "First",
    detail: "Where this shot starts.",
    connectedKey: "hasFirstFrame",
    positionClass: "!left-8 !-translate-x-1/2",
  },
  {
    id: "last_frame",
    label: "Last keyframe",
    shortLabel: "Last",
    detail: "Where this shot lands.",
    connectedKey: "hasLastFrame",
    positionClass: "!left-1/2 !-translate-x-1/2",
  },
  {
    id: "reference",
    label: "Reference image",
    shortLabel: "Reference",
    detail: "Keeps subject and style consistent.",
    connectedKey: "hasReference",
    positionClass: "!left-auto !right-8 !translate-x-1/2",
  },
] as const;

function VideoGenerationNodeImpl({ id, data: d, selected }: NodeProps<VideoGenerationNodeKind>) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const gen = useNodeGeneration(id);
  const cancelNodeJob = useVideoStudioStore((s) => s.cancelNodeJob);
  const running = gen.status === "queued" || gen.status === "running" || gen.status === "polling";
  const ambiguous = gen.status === "ambiguous";
  const failed = gen.status === "failed";
  const expired = gen.status === "expired";
  const retryableIssue = failed || expired;
  const inputs = {
    hasPrompt: d.hasPrompt || Boolean(d.hasEmbeddedPrompt),
    hasFirstFrame: d.hasFirstFrame,
    hasLastFrame: d.hasLastFrame,
    hasReference: d.hasReference,
  };
  const model = getVideoStudioModelOption(typeof d.model === "string" ? d.model : "");
  const durationSeconds = normalizeVideoDurationSeconds(d.seconds, model.value);
  const durationBounds = videoDurationBoundsForModel(model.value);
  const blocker = videoGenerationRunBlocker(inputs, {
    modelLabel: model.label,
    capabilities: model.capabilities,
  });
  const mode = videoGenerationMode(inputs);
  const inputSummary = [
    d.hasPrompt ? "motion prompt" : d.hasEmbeddedPrompt ? "saved motion prompt" : null,
    d.hasFirstFrame ? "first frame" : null,
    d.hasLastFrame ? "last frame" : null,
    d.hasReference ? "reference image" : null,
  ]
    .filter(Boolean)
    .join(" + ");
  const requestRun = () => setConfirmOpen(true);
  const disabledReason = ambiguous
    ? "Provider submission status is unknown. Automatic retry is blocked to prevent a duplicate charge."
    : running
      ? "Generation in progress…"
      : blocker;

  return (
    <NodeCard
      Icon={VideoGenerationIcon}
      title={d.title || "Video generation"}
      mode={MODE_LABEL[mode]}
      selected={selected}
      running={running}
      error={gen.error ?? (retryableIssue ? "Generation did not complete." : null)}
      onRetry={retryableIssue ? requestRun : undefined}
      targets={[
        {
          id: "prompt",
          position: Position.Left,
          connected: d.hasPrompt,
          label: d.hasPrompt
            ? "Motion prompt connected"
            : d.hasEmbeddedPrompt
              ? "Saved motion prompt"
              : "Motion prompt",
        },
      ]}
      sources={[{ id: "out", position: Position.Right, connected: d.outputConnected, label: "Clip output" }]}
    >
      <div className="relative grid grid-cols-3 gap-1 rounded-md border border-border bg-surface px-1.5 py-1.5">
        {CHECKPOINT_SLOTS.map((slot) => {
          const connected = Boolean(d[slot.connectedKey]);
          const supported = isVideoInputSlotSupported(model.capabilities, slot.id);
          const tooltip = `${slot.label}: ${slot.detail}`;
          return (
            <div key={slot.id} className="min-w-0 text-center" title={tooltip}>
              <Handle
                id={slot.id}
                type="target"
                position={Position.Top}
                aria-label={tooltip}
                title={tooltip}
                className={cn(
                  checkpointHandleClass,
                  slot.positionClass,
                  connected && !supported ? handleUnsupported : connected ? handleConnected : handleEmpty,
                )}
              />
              <span
                className={cn(
                  "mx-auto mb-1 block size-1.5 rounded-full",
                  connected && !supported ? "bg-destructive" : connected ? "bg-accent" : "bg-border",
                )}
              />
              <span className="block truncate text-xs font-semibold text-text-primary">{slot.shortLabel}</span>
              <span
                className={cn(
                  "block truncate text-xs",
                  connected && !supported ? "text-destructive" : "text-text-muted",
                )}
              >
                {connected ? (supported ? "Connected" : "Unsupported") : "Open"}
              </span>
            </div>
          );
        })}
      </div>

      {gen.status === "completed" && gen.resultAssetId ? (
        <figure className="overflow-hidden rounded-md border border-border bg-surface">
          <HoverPreviewVideo
            src={videoAssetUrl(d.projectId, gen.resultAssetId)}
            className="block aspect-video w-full object-cover"
          />
        </figure>
      ) : (
        <div className="flex aspect-video w-full items-center justify-center rounded-md border border-dashed border-border bg-surface text-xs text-text-muted">
          {running ? "Generating…" : d.hasEmbeddedPrompt || d.hasPrompt ? "Prompt ready, no clip yet" : "No clip yet"}
        </div>
      )}

      <DurationStepper
        value={durationSeconds}
        min={durationBounds.min}
        max={durationBounds.max}
        step={durationBounds.step}
        onChange={(seconds) => d.onConfigChange?.({ seconds: normalizeVideoDurationSeconds(seconds, model.value) })}
      />

      <p className="text-xs text-text-muted">
        {model.label} · {model.estimatedCostLevel} cost estimate · exact provider price unavailable
      </p>
      {gen.status === "completed" ? (
        <p className="text-xs text-text-secondary">
          Rendered with {gen.model || model.label} · Actual cost{" "}
          {gen.costUsd == null ? "unavailable" : `$${gen.costUsd.toFixed(4)}`}
        </p>
      ) : null}
      {!running ? (
        <p className="text-xs text-text-muted">Run submits this clip and may spend provider credits.</p>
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
      {disabledReason && !running && <p className="text-xs text-text-muted">{disabledReason}</p>}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title="Generate this video clip?"
        description={`Model: ${model.label}. Duration: ${durationSeconds} seconds. Inputs: ${inputSummary || "none"}. Cost estimate: ${model.estimatedCostLevel}; exact provider price is unavailable. Confirming may spend provider credits.`}
        confirmLabel="Generate clip"
        onConfirm={() => d.onRun?.()}
      />
    </NodeCard>
  );
}

export const VideoGenerationNode = memo(VideoGenerationNodeImpl);

const checkpointHandleClass = "!absolute !-top-3 !size-6 !rounded-full !border-2 !-translate-y-1/2 transition-colors";
const handleConnected = "!border-accent !bg-accent";
const handleUnsupported = "!border-destructive !bg-destructive";
const handleEmpty = "!border-border-strong !bg-white hover:!border-accent";

function DurationStepper({
  value,
  min,
  max,
  step,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (seconds: number) => void;
}) {
  const apply = (next: number) => onChange(Math.min(max, Math.max(min, Math.floor(next))));
  return (
    <div className="nodrag flex items-center justify-between gap-2 rounded-md border border-border bg-white px-2 py-1">
      <span className="text-xs font-medium text-text-muted">Duration</span>
      <fieldset className="flex items-center gap-1" aria-label="Clip duration">
        <button
          type="button"
          className="flex size-6 items-center justify-center rounded border border-border text-sm text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          disabled={value <= min}
          onClick={() => apply(value - step)}
          aria-label="Decrease clip duration"
        >
          -
        </button>
        <input
          className="h-6 w-10 rounded border border-border bg-surface text-center text-xs font-semibold text-text-primary outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          step={step}
          value={value}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => {
            const next = event.currentTarget.valueAsNumber;
            if (!Number.isNaN(next)) apply(next);
          }}
          aria-label="Clip duration seconds"
        />
        <span className="text-xs text-text-muted">s</span>
        <button
          type="button"
          className="flex size-6 items-center justify-center rounded border border-border text-sm text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          disabled={value >= max}
          onClick={() => apply(value + step)}
          aria-label="Increase clip duration"
        >
          +
        </button>
      </fieldset>
    </div>
  );
}
