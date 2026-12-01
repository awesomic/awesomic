import { useMemo } from "react";
import type { VideoGraphNode, VideoNodeType } from "../../api/video-studio";
import { useTeamMediaAllowlist } from "../../hooks/use-team-media-allowlist";
import { isMediaModelAllowedByTeam, type TeamMediaAllowlist } from "../../lib/team-media-allowlist";
import { normalizeVideoDurationSeconds, videoDurationBoundsForModel } from "../../lib/video-duration-settings";
import {
  getVideoStudioModelOption,
  IMAGE_GEN_MODELS,
  VIDEO_GEN_MODELS,
  type VideoStudioModelOption,
} from "../../lib/video-models";
import { useVideoStudioStore } from "../../stores/video-studio-store";
import {
  ClipSequenceIcon,
  ImageGenerationIcon,
  ImageInputIcon,
  SparklesIcon,
  TextInputIcon,
  VideoGenerationIcon,
} from "../icons";
import { Checkbox } from "../ui/checkbox";
import { cn } from "../ui/cn";
import { Textarea } from "../ui/textarea";
import {
  formatVideoInputList,
  isVideoInputSlotSupported,
  unsupportedVideoInputLabels,
  type VideoInputSlot,
} from "./nodes/mode-from-inputs";

export interface VideoStudioInspectorProps {
  className?: string;
  excludedVideoModels?: readonly string[];
  onExcludedVideoModelsChange?: (models: string[]) => void;
  modelPolicySaving?: boolean;
}

const FIELD_LABEL = "text-xs font-medium uppercase tracking-wider text-text-muted";
const NATIVE_SELECT =
  "block w-full appearance-none rounded-md border border-border bg-white px-2.5 py-1.5 text-sm text-text-primary " +
  "shadow-sm hover:border-border-strong focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/20";

const NODE_META: Record<VideoNodeType, { title: string; Icon: React.ComponentType<{ className?: string }> }> = {
  text_input: { title: "Text input", Icon: TextInputIcon },
  image_input: { title: "Image input", Icon: ImageInputIcon },
  image_generation: { title: "Image generation", Icon: ImageGenerationIcon },
  video_generation: { title: "Video generation", Icon: VideoGenerationIcon },
  clip_sequence: { title: "Clip sequence", Icon: ClipSequenceIcon },
};

export function VideoStudioInspector({
  className,
  excludedVideoModels = [],
  onExcludedVideoModelsChange,
  modelPolicySaving = false,
}: VideoStudioInspectorProps) {
  const selectedNodeId = useVideoStudioStore((s) => s.selectedNodeId);
  const nodes = useVideoStudioStore((s) => s.nodes);
  const edges = useVideoStudioStore((s) => s.edges);
  const updateNodeConfig = useVideoStudioStore((s) => s.updateNodeConfig);

  const node = useMemo(
    () => (selectedNodeId ? (nodes.find((n) => n.id === selectedNodeId) ?? null) : null),
    [selectedNodeId, nodes],
  );
  const connectedHandles = useMemo(() => {
    if (!node) return new Set<string>();
    return new Set(edges.filter((edge) => edge.targetNodeId === node.id).map((edge) => edge.targetHandle));
  }, [edges, node]);

  const meta = node ? NODE_META[node.nodeType] : null;
  return (
    <aside
      className={cn(
        "flex h-full w-full flex-col gap-4 border-l border-border bg-white px-4 py-4",
        "overflow-y-auto",
        className,
      )}
      aria-label={meta ? `${meta.title} inspector` : "Inspector"}
    >
      <ProjectModelPolicy
        excludedVideoModels={excludedVideoModels}
        disabled={!onExcludedVideoModelsChange || modelPolicySaving}
        {...(onExcludedVideoModelsChange ? { onChange: onExcludedVideoModelsChange } : {})}
      />
      <div className="border-t border-border" />
      {node && meta ? (
        <>
          <header className="flex items-center gap-2">
            <meta.Icon className="size-4 text-text-secondary" />
            <span className="flex-1 text-xs font-semibold uppercase tracking-wider text-text-primary">
              {meta.title}
            </span>
          </header>
          <NodeFields
            node={node}
            connectedHandles={connectedHandles}
            excludedVideoModels={excludedVideoModels}
            onPatch={(patch) => updateNodeConfig(node.id, patch)}
          />
        </>
      ) : (
        <EmptyInspector />
      )}
    </aside>
  );
}

interface FieldsProps {
  node: VideoGraphNode;
  connectedHandles: ReadonlySet<string>;
  excludedVideoModels: readonly string[];
  onPatch: (patch: Record<string, unknown>) => void;
}

function NodeFields({ node, connectedHandles, excludedVideoModels, onPatch }: FieldsProps) {
  // The team ceiling, read once here rather than inside each branch: hooks
  // cannot be called conditionally, and both media node types need it.
  const teamImageAllowlist = useTeamMediaAllowlist("image");
  const teamVideoAllowlist = useTeamMediaAllowlist("video");
  const cfg = node.config as Record<string, unknown>;
  switch (node.nodeType) {
    case "text_input":
      return (
        <label className="flex flex-col gap-1">
          <span className={FIELD_LABEL}>Prompt</span>
          <Textarea
            rows={6}
            value={typeof cfg.prompt === "string" ? cfg.prompt : ""}
            onChange={(e) => onPatch({ prompt: e.target.value })}
            placeholder="Describe what you want…"
          />
          <span className="text-xs text-text-muted">
            This text feeds any generation node connected downstream from this input.
          </span>
        </label>
      );

    case "image_input": {
      const assetLabel = typeof cfg.assetLabel === "string" ? cfg.assetLabel : null;
      const assetId = typeof cfg.assetId === "string" ? cfg.assetId : null;
      return (
        <div className="flex flex-col gap-2">
          <span className={FIELD_LABEL}>Source</span>
          <p className="text-sm text-text-secondary">
            {assetId ? (assetLabel ?? "Image selected") : "No image attached yet."}
          </p>
          <p className="text-xs text-text-muted">Upload or pick a previously generated image directly on the node.</p>
        </div>
      );
    }

    case "image_generation":
    case "video_generation": {
      const value = typeof cfg.model === "string" ? cfg.model : "";
      const options =
        node.nodeType === "image_generation"
          ? allowedImageModelOptions(value, teamImageAllowlist)
          : allowedVideoModelOptions(excludedVideoModels, value, teamVideoAllowlist);
      const savedPrompt = typeof cfg.prompt === "string" && cfg.prompt.trim() ? cfg.prompt.trim() : null;
      const selectedVideoModel = node.nodeType === "video_generation" ? getVideoStudioModelOption(value) : null;
      const capabilityHint = selectedVideoModel ? videoModelCapabilityHint(selectedVideoModel.capabilities) : null;
      const durationSeconds =
        node.nodeType === "video_generation" ? normalizeVideoDurationSeconds(cfg.seconds, value) : null;
      const durationBounds = node.nodeType === "video_generation" ? videoDurationBoundsForModel(value) : null;
      return (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className={FIELD_LABEL}>Model</span>
            <ModelSelect
              options={options}
              value={value}
              onChange={(next) => {
                const patch: Record<string, unknown> = { model: next || undefined };
                if (node.nodeType === "video_generation") {
                  patch.seconds = normalizeVideoDurationSeconds(cfg.seconds, next);
                }
                onPatch(patch);
              }}
              ariaLabel={`${node.nodeType === "image_generation" ? "Image" : "Video"} model`}
            />
            <span className="text-xs text-text-muted">Leave on Default to use the project preset.</span>
            {node.nodeType === "video_generation" && value && excludedVideoModels.includes(value) ? (
              <span className="text-xs text-destructive">
                This saved model is excluded by the project policy. Select an allowed model before running.
              </span>
            ) : null}
            {selectedVideoModel ? (
              <span
                className={cn(
                  "text-xs",
                  selectedVideoModel.tier === "premium" ? "text-destructive" : "text-text-muted",
                )}
              >
                {selectedVideoModel.hint}
              </span>
            ) : null}
            {capabilityHint ? <span className="text-xs text-text-muted">{capabilityHint}</span> : null}
          </label>
          {selectedVideoModel ? (
            <KeyframeSupport
              model={selectedVideoModel}
              connectedHandles={connectedHandles}
              excludedVideoModels={excludedVideoModels}
            />
          ) : null}
          {durationSeconds != null && durationBounds ? (
            <DurationControl
              value={durationSeconds}
              min={durationBounds.min}
              max={durationBounds.max}
              step={durationBounds.step}
              note={durationBounds.note}
              onChange={(seconds) => onPatch({ seconds: normalizeVideoDurationSeconds(seconds, value) })}
            />
          ) : null}
          <div className="flex items-center gap-1.5 rounded-lg bg-surface px-3 py-2 text-xs text-text-secondary">
            <SparklesIcon className="size-3.5 text-text-muted" />
            <span>
              {savedPrompt
                ? "This node has a saved storyboard prompt. Run it now, or connect a text node to override it."
                : "Connect a prompt, then add keyframes when the selected model supports them."}
            </span>
          </div>
          {savedPrompt ? (
            <div className="rounded-lg border border-border bg-background px-3 py-2 text-xs leading-snug text-text-secondary">
              {savedPrompt}
            </div>
          ) : null}
        </div>
      );
    }

    case "clip_sequence": {
      const clips = Array.isArray(cfg.clipAssetIds) ? cfg.clipAssetIds : [];
      return (
        <div className="flex flex-col gap-2">
          <span className={FIELD_LABEL}>Sequence</span>
          <p className="text-sm text-text-secondary">
            {clips.length === 0
              ? "Connect video clips to assemble a sequence."
              : `${clips.length} ${clips.length === 1 ? "clip" : "clips"} in sequence.`}
          </p>
          <p className="text-xs text-text-muted">Reorder and remove clips directly on the node.</p>
        </div>
      );
    }
  }
}

const KEYFRAME_SLOTS: ReadonlyArray<{
  handle: VideoInputSlot;
  label: string;
  description: string;
}> = [
  { handle: "first_frame", label: "First keyframe", description: "Where this shot starts." },
  { handle: "last_frame", label: "Last keyframe", description: "Where this shot should land." },
  { handle: "reference", label: "Reference image", description: "Keeps subject and style consistent." },
];

function KeyframeSupport({
  model,
  connectedHandles,
  excludedVideoModels,
}: {
  model: ReturnType<typeof getVideoStudioModelOption>;
  connectedHandles: ReadonlySet<string>;
  excludedVideoModels: readonly string[];
}) {
  const inputs = {
    hasPrompt: true,
    hasFirstFrame: connectedHandles.has("first_frame"),
    hasLastFrame: connectedHandles.has("last_frame"),
    hasReference: connectedHandles.has("reference"),
  };
  const unsupportedInputs = unsupportedVideoInputLabels(inputs, model.capabilities);
  const unsupportedInputList = formatVideoInputList(unsupportedInputs);
  const compatibleAllowedModels = VIDEO_GEN_MODELS.filter((candidate) => !excludedVideoModels.includes(candidate.value))
    .filter((candidate) => unsupportedVideoInputLabels(inputs, candidate.capabilities).length === 0)
    .map((candidate) => candidate.label);
  const remediation =
    compatibleAllowedModels.length > 0
      ? `Switch to ${compatibleAllowedModels.slice(0, 2).join(" or ")}, or disconnect unsupported inputs.`
      : "No allowed project model supports this input mix. Disconnect unsupported inputs or change the model policy.";

  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border bg-surface px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className={FIELD_LABEL}>Keyframes</span>
        {model.estimatedCostLevel === "high" ? (
          <span className="text-xs font-medium uppercase tracking-wide text-destructive">Expensive</span>
        ) : null}
      </div>
      <div className="flex flex-col gap-1.5">
        {KEYFRAME_SLOTS.map((slot) => {
          const connected = connectedHandles.has(slot.handle);
          const supported = isVideoInputSlotSupported(model.capabilities, slot.handle);
          return (
            <div key={slot.handle} className="flex items-start gap-2 text-xs leading-snug">
              <span
                className={cn(
                  "mt-1 size-1.5 rounded-full",
                  connected && supported
                    ? "bg-accent"
                    : connected && !supported
                      ? "bg-destructive"
                      : supported
                        ? "bg-text-muted"
                        : "bg-border",
                )}
                aria-hidden="true"
              />
              <span className="flex flex-1 flex-col">
                <span className={cn("font-medium", supported ? "text-text-secondary" : "text-text-muted")}>
                  {slot.label}
                </span>
                <span className={cn(connected && !supported ? "text-destructive" : "text-text-muted")}>
                  {connected && !supported ? `${model.label} cannot use this input.` : slot.description}
                </span>
              </span>
            </div>
          );
        })}
      </div>
      {unsupportedInputs.length > 0 ? (
        <div className="rounded-md border border-destructive/20 bg-destructive/5 px-2.5 py-2 text-xs leading-snug text-destructive">
          {model.label} cannot use {unsupportedInputList}. {remediation}
        </div>
      ) : null}
    </section>
  );
}

function videoModelCapabilityHint(capabilities: ReturnType<typeof getVideoStudioModelOption>["capabilities"]): string {
  if (capabilities.inputReferences) return "Supports prompt, first/last keyframes, and reference images.";
  if (capabilities.frameImages.includes("last_frame")) return "Supports prompt and first/last keyframes.";
  if (capabilities.frameImages.includes("first_frame")) return "Supports prompt and first-frame image input.";
  return "Prompt-only. Use text only, or choose an allowed model that supports keyframes and reference images.";
}

function DurationControl({
  value,
  min,
  max,
  step,
  note,
  onChange,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  note: string;
  onChange: (seconds: number) => void;
}) {
  const apply = (next: number) => onChange(Math.min(max, Math.max(min, Math.floor(next))));
  return (
    <section className="flex flex-col gap-2 rounded-lg border border-border bg-surface px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className={FIELD_LABEL}>Duration</span>
        <span className="text-xs font-medium text-text-secondary">{value}s</span>
      </div>
      <fieldset className="flex items-center gap-1" aria-label="Clip duration">
        <button
          type="button"
          className="flex size-8 items-center justify-center rounded-md border border-border bg-white text-sm text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          disabled={value <= min}
          onClick={() => apply(value - step)}
          aria-label="Decrease clip duration"
        >
          -
        </button>
        <input
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-white text-center text-sm font-semibold text-text-primary outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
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
        <button
          type="button"
          className="flex size-8 items-center justify-center rounded-md border border-border bg-white text-sm text-text-secondary transition-colors hover:border-border-strong hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40"
          disabled={value >= max}
          onClick={() => apply(value + step)}
          aria-label="Increase clip duration"
        >
          +
        </button>
      </fieldset>
      <p className="text-xs leading-snug text-text-muted">{note}</p>
    </section>
  );
}

function ModelSelect({
  options,
  value,
  onChange,
  ariaLabel,
}: {
  options: ReadonlyArray<VideoStudioModelOption & { disabled?: boolean }>;
  value: string;
  onChange: (next: string) => void;
  ariaLabel: string;
}) {
  return (
    <select className={NATIVE_SELECT} value={value} onChange={(e) => onChange(e.target.value)} aria-label={ariaLabel}>
      {options.map((opt) => (
        <option key={opt.value || "default"} value={opt.value} disabled={opt.disabled}>
          {opt.label}
        </option>
      ))}
    </select>
  );
}

/**
 * Options for one media picker, narrowed by both policies that can forbid a
 * model: the team owner's allowlist (the ceiling) and the project's exclusions.
 *
 * The empty-valued "project default" option always survives — it names no model,
 * so it cannot be forbidden, and dropping it would remove the only way to fall
 * back to the resolved default.
 */
function narrowToTeamAllowlist<T extends { value: string }>(
  options: readonly T[],
  teamAllowlist: TeamMediaAllowlist,
): readonly T[] {
  if (teamAllowlist === null) return options;
  return options.filter((option) => !option.value || isMediaModelAllowedByTeam(teamAllowlist, option.value));
}

/**
 * The image equivalent, and it exists so the two branches behave the same.
 *
 * Filtering alone was wrong here for exactly the reason the video branch already
 * handled: this is a controlled `<select>`, so dropping the saved value leaves
 * no matching option and the control silently shows a different model as chosen.
 * Images have no per-project exclusion list, so the team is the only cause.
 */
export function allowedImageModelOptions(
  selectedModel: string,
  teamAllowlist: TeamMediaAllowlist = null,
): ReadonlyArray<VideoStudioModelOption & { disabled?: boolean }> {
  const allowed = narrowToTeamAllowlist(IMAGE_GEN_MODELS, teamAllowlist);
  if (!selectedModel || isMediaModelAllowedByTeam(teamAllowlist, selectedModel)) return allowed;
  const selected = IMAGE_GEN_MODELS.find((option) => option.value === selectedModel) ?? {
    value: selectedModel,
    label: selectedModel,
  };
  return [{ ...selected, label: `${selected.label} (not allowed by team)`, disabled: true }, ...allowed];
}

export function allowedVideoModelOptions(
  excludedVideoModels: readonly string[],
  selectedModel: string,
  teamAllowlist: TeamMediaAllowlist = null,
): ReadonlyArray<VideoStudioModelOption & { disabled?: boolean }> {
  const excluded = new Set(excludedVideoModels);
  const allowed = narrowToTeamAllowlist(
    VIDEO_GEN_MODELS.filter((option) => !option.value || !excluded.has(option.value)),
    teamAllowlist,
  );
  // A saved model can become unavailable two ways, and BOTH have to keep a
  // visible row. This is a controlled <select>: drop the selected value and the
  // control renders with no matching option, so it silently shows something
  // else and the person is never told why their choice vanished.
  //
  // The two causes need different words. The project excluded it — editable
  // here, in the project's own policy. The team forbade it — only the owner can
  // undo that, so "excluded" would send them to the wrong setting.
  if (!selectedModel) return allowed;
  const forbiddenByTeam = !isMediaModelAllowedByTeam(teamAllowlist, selectedModel);
  const excludedByProject = excluded.has(selectedModel);
  if (!forbiddenByTeam && !excludedByProject) return allowed;
  const selected = VIDEO_GEN_MODELS.find((option) => option.value === selectedModel) ?? {
    value: selectedModel,
    label: selectedModel,
  };
  // Team outranks project when both apply, matching `resolveMediaModelDenial`
  // on the server: the stronger, less locally-changeable cause is the one the
  // person is told about.
  const suffix = forbiddenByTeam ? "not allowed by team" : "excluded";
  return [{ ...selected, label: `${selected.label} (${suffix})`, disabled: true }, ...allowed];
}

export function ProjectModelPolicy({
  excludedVideoModels,
  disabled,
  onChange,
}: {
  excludedVideoModels: readonly string[];
  disabled: boolean;
  onChange?: (models: string[]) => void;
}) {
  const configurableModels = VIDEO_GEN_MODELS.filter((option) => option.value);
  return (
    <section className="flex flex-col gap-2" aria-label="Project video model policy">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-semibold uppercase tracking-wider text-text-primary">Model policy</span>
        <span className="text-xs text-text-muted">{excludedVideoModels.length} excluded</span>
      </div>
      <p className="text-xs leading-snug text-text-muted">
        Excluded models are hidden from choices and blocked for both manual and agent runs.
      </p>
      <div className="flex flex-col gap-2">
        {configurableModels.map((model) => {
          const checked = excludedVideoModels.includes(model.value);
          return (
            <label key={model.value} className="flex items-center gap-2 text-xs text-text-secondary">
              <Checkbox
                checked={checked}
                disabled={disabled}
                aria-label={`Exclude ${model.label}`}
                onCheckedChange={(next) => {
                  if (!onChange) return;
                  onChange(
                    next === true
                      ? [...excludedVideoModels, model.value]
                      : excludedVideoModels.filter((value) => value !== model.value),
                  );
                }}
              />
              <span className="flex-1">{model.label}</span>
              <span className={checked ? "text-destructive" : "text-text-muted"}>
                {checked ? "Excluded" : "Allowed"}
              </span>
            </label>
          );
        })}
      </div>
    </section>
  );
}

function EmptyInspector() {
  return (
    <div className="flex min-h-32 flex-1 flex-col items-center justify-center gap-2 px-2 text-center">
      <SparklesIcon className="size-4 text-text-muted" />
      <p className="text-sm text-text-secondary">Select a node to edit its settings.</p>
    </div>
  );
}
