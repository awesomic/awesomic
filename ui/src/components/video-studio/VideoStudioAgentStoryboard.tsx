import { AlertCircle, CheckCircle2, GitBranch, Loader2, Plus, Sparkles, Trash2, WalletCards } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  applyVideoStoryboard,
  draftVideoStoryboard,
  previewVideoStoryboard,
  type VideoPlatform,
  type VideoStoryboardApplyResult,
  type VideoStoryboardFrameMode,
  type VideoStoryboardGraphSummary,
  type VideoStoryboardInput,
  type VideoStoryboardPreview,
  type VideoStoryboardShotInput,
} from "../../api/video-studio";
import { useTeamMediaAllowlist } from "../../hooks/use-team-media-allowlist";
import { isMediaModelAllowedByTeam } from "../../lib/team-media-allowlist";
import { VIDEO_GEN_MODELS } from "../../lib/video-models";
import { useVideoStudioStore } from "../../stores/video-studio-store";
import { secureUuid } from "../../utils/uuid";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export interface VideoStudioAgentStoryboardProps {
  open: boolean;
  onClose: () => void;
  onApplied?: (result: VideoStoryboardApplyResult) => void | Promise<void>;
  projectId: string;
  projectTitle: string;
  objective?: string | null;
  platform: string;
  durationSeconds: number;
}

const PLATFORM_OPTIONS: Array<{ value: VideoPlatform; label: string }> = [
  { value: "instagram_reels", label: "Instagram Reels" },
  { value: "instagram_feed", label: "Instagram Feed" },
  { value: "tiktok", label: "TikTok" },
  { value: "facebook_feed", label: "Facebook Feed" },
  { value: "youtube_preroll", label: "YouTube Pre-roll" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "universal", label: "Universal" },
];

const DEFAULT_STORYBOARD_MODEL = "google/veo-3.1-lite";
const MODEL_OPTIONS = VIDEO_GEN_MODELS.filter((option) => option.value.length > 0);

const FRAME_MODE_OPTIONS: Array<{ value: VideoStoryboardFrameMode; label: string }> = [
  { value: "keyframes", label: "First + last keyframes" },
  { value: "reference", label: "Reference prompt only" },
  { value: "keyframes_and_reference", label: "Keyframes + reference" },
];

function normalizePlatform(platform: string): VideoPlatform {
  return PLATFORM_OPTIONS.some((option) => option.value === platform) ? (platform as VideoPlatform) : "universal";
}

function initialShotCount(durationSeconds: number): number {
  if (durationSeconds <= 10) return 3;
  if (durationSeconds >= 30) return 6;
  return 4;
}

function clampedInteger(raw: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function makeShot(index: number, model: string): VideoStoryboardShotInput {
  const number = index + 1;
  return {
    id: `shot-${number}`,
    title: `Shot ${number}`,
    prompt: `Shot ${number}: describe the motion, subject, camera move, and intended viewer feeling.`,
    firstKeyframePrompt: `Opening frame for shot ${number}: composition, subject pose, environment, lighting.`,
    lastKeyframePrompt: `Closing frame for shot ${number}: changed pose, composition, and transition-ready ending.`,
    referencePrompt: `Reference direction for shot ${number}: visual style, brand cues, texture, color, and exclusions.`,
    model,
  };
}

function resizeShots(
  current: VideoStoryboardShotInput[],
  nextCount: number,
  model: string,
): VideoStoryboardShotInput[] {
  if (nextCount <= current.length) return current.slice(0, nextCount);
  const next = [...current];
  while (next.length < nextCount) next.push(makeShot(next.length, model));
  return next;
}

function SummaryMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-background px-3 py-2">
      <div className="text-sm font-semibold text-foreground">{value}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

function GraphSummary({ summary, durationSeconds }: { summary: VideoStoryboardGraphSummary; durationSeconds: number }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      <SummaryMetric label="Shots" value={`${summary.shotCount}`} />
      <SummaryMetric label="Duration" value={`${durationSeconds}s`} />
      <SummaryMetric label="Graph" value={`${summary.nodeCount} nodes`} />
      <SummaryMetric label="Links" value={`${summary.edgeCount} edges`} />
      <SummaryMetric label="Keyframes" value={`${summary.keyframeCount}`} />
      <SummaryMetric label="References" value={`${summary.referenceCount}`} />
    </div>
  );
}

export function VideoStudioAgentStoryboard({
  open,
  onClose,
  onApplied,
  projectId,
  projectTitle,
  objective,
  platform,
  durationSeconds,
}: VideoStudioAgentStoryboardProps) {
  const normalizedPlatform = normalizePlatform(platform);
  const [title, setTitle] = useState(projectTitle || "Untitled video");
  const [storyObjective, setStoryObjective] = useState(objective ?? "");
  const [selectedPlatform, setSelectedPlatform] = useState<VideoPlatform>(normalizedPlatform);
  const [targetDuration, setTargetDuration] = useState(durationSeconds);
  const [targetDurationDraft, setTargetDurationDraft] = useState(String(durationSeconds));
  const [defaultModel, setDefaultModel] = useState(DEFAULT_STORYBOARD_MODEL);
  // This model is written into every shot the storyboard plans, so offering a
  // forbidden one would queue a whole storyboard the worker then refuses. The
  // current value stays listed even when forbidden, so the select never renders
  // without a matching option.
  const teamVideoAllowlist = useTeamMediaAllowlist("video");
  const modelOptions = MODEL_OPTIONS.filter(
    (option) => option.value === defaultModel || isMediaModelAllowedByTeam(teamVideoAllowlist, option.value),
  );
  const [frameMode, setFrameMode] = useState<VideoStoryboardFrameMode>("keyframes_and_reference");
  const [shotCount, setShotCount] = useState(() => initialShotCount(durationSeconds));
  const [shotCountDraft, setShotCountDraft] = useState(() => String(initialShotCount(durationSeconds)));
  const [shots, setShots] = useState<VideoStoryboardShotInput[]>(() =>
    resizeShots([], initialShotCount(durationSeconds), DEFAULT_STORYBOARD_MODEL),
  );
  const [preview, setPreview] = useState<VideoStoryboardPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [applying, setApplying] = useState(false);
  const [draftMessage, setDraftMessage] = useState<string | null>(null);
  const [appliedMessage, setAppliedMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const nextShotCount = initialShotCount(durationSeconds);
    setTitle(projectTitle || "Untitled video");
    setStoryObjective(objective ?? "");
    setSelectedPlatform(normalizePlatform(platform));
    setTargetDuration(durationSeconds);
    setTargetDurationDraft(String(durationSeconds));
    setShotCount(nextShotCount);
    setShotCountDraft(String(nextShotCount));
    setShots(resizeShots([], nextShotCount, defaultModel || DEFAULT_STORYBOARD_MODEL));
    setPreview(null);
    setDraftMessage(null);
    setAppliedMessage(null);
    setError(null);
  }, [defaultModel, durationSeconds, objective, open, platform, projectTitle]);

  const payload = useMemo<VideoStoryboardInput>(
    () => ({
      title: title.trim(),
      objective: storyObjective.trim(),
      platform: selectedPlatform,
      durationSeconds: targetDuration,
      shotCount,
      defaultModel,
      frameMode,
      shots: shots.map((shot) => ({
        ...shot,
        title: shot.title.trim(),
        prompt: shot.prompt.trim(),
        firstKeyframePrompt: shot.firstKeyframePrompt.trim(),
        lastKeyframePrompt: shot.lastKeyframePrompt.trim(),
        referencePrompt: shot.referencePrompt.trim(),
      })),
    }),
    [defaultModel, frameMode, selectedPlatform, shotCount, shots, storyObjective, targetDuration, title],
  );
  const canPreview =
    payload.title.length > 0 &&
    payload.objective.length > 0 &&
    payload.shots.length > 0 &&
    payload.shots.every((shot) => shot.prompt.length > 0);
  const canDraft = payload.title.length > 0 && payload.objective.length > 0 && shotCount > 0;
  const canApply = preview != null && canPreview;

  const markDirty = () => {
    setPreview(null);
    setDraftMessage(null);
    setAppliedMessage(null);
    setError(null);
  };

  const updateShot = (index: number, patch: Partial<VideoStoryboardShotInput>) => {
    markDirty();
    setShots((current) => current.map((shot, i) => (i === index ? { ...shot, ...patch } : shot)));
  };

  const updateTargetDuration = (nextValue: string) => {
    markDirty();
    setTargetDurationDraft(nextValue);
    if (!nextValue.trim()) return;
    setTargetDuration(clampedInteger(nextValue, 3, 120, targetDuration));
  };

  const commitTargetDuration = () => {
    const nextDuration = clampedInteger(targetDurationDraft, 3, 120, targetDuration);
    setTargetDuration(nextDuration);
    setTargetDurationDraft(String(nextDuration));
  };

  const updateShotCount = (nextValue: string) => {
    markDirty();
    setShotCountDraft(nextValue);
    if (!nextValue.trim()) return;
    const nextCount = clampedInteger(nextValue, 1, 8, shotCount);
    setShotCount(nextCount);
    setShots((current) => resizeShots(current, nextCount, defaultModel));
  };

  const commitShotCount = () => {
    const nextCount = clampedInteger(shotCountDraft, 1, 8, shotCount);
    setShotCount(nextCount);
    setShotCountDraft(String(nextCount));
    setShots((current) => resizeShots(current, nextCount, defaultModel));
  };

  const updateDefaultModel = (nextModel: string) => {
    markDirty();
    setDefaultModel(nextModel);
    setShots((current) => current.map((shot) => ({ ...shot, model: nextModel })));
  };

  const addShot = () => {
    const nextCount = Math.min(8, shotCount + 1);
    markDirty();
    setShotCount(nextCount);
    setShotCountDraft(String(nextCount));
    setShots((current) => resizeShots(current, nextCount, defaultModel));
  };

  const removeShot = (index: number) => {
    if (shots.length <= 1) return;
    const next = shots.filter((_, i) => i !== index);
    markDirty();
    setShotCount(next.length);
    setShotCountDraft(String(next.length));
    setShots(next);
  };

  const handlePreview = async () => {
    if (!canPreview) return;
    setPreviewing(true);
    setError(null);
    setAppliedMessage(null);
    try {
      const result = await previewVideoStoryboard(projectId, payload);
      setPreview(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Storyboard preview failed.");
    } finally {
      setPreviewing(false);
    }
  };

  const handleDraft = async () => {
    if (!canDraft) return;
    setDrafting(true);
    setError(null);
    setPreview(null);
    setDraftMessage(null);
    setAppliedMessage(null);
    try {
      const result = await draftVideoStoryboard(projectId, payload);
      const nextShots = result.shots.map((shot, index): VideoStoryboardShotInput => {
        const fallback = makeShot(index, defaultModel);
        return {
          ...fallback,
          title: shot.title || fallback.title,
          prompt: shot.prompt,
          firstKeyframePrompt: shot.firstKeyframePrompt || fallback.firstKeyframePrompt,
          lastKeyframePrompt: shot.lastKeyframePrompt || fallback.lastKeyframePrompt,
          referencePrompt: shot.referencePrompt || fallback.referencePrompt,
          model: shot.model || defaultModel,
          ...(shot.seconds !== undefined ? { seconds: shot.seconds } : {}),
        };
      });
      setShots(nextShots);
      setShotCount(nextShots.length);
      setShotCountDraft(String(nextShots.length));
      setDraftMessage(result.note || `AI drafted ${nextShots.length} shots. Review before previewing.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "AI storyboard draft failed.");
    } finally {
      setDrafting(false);
    }
  };

  const handleApply = async () => {
    if (!canApply) return;
    setApplying(true);
    setError(null);
    try {
      const store = useVideoStudioStore.getState();
      await store.flush();
      const result = await applyVideoStoryboard(projectId, payload, {
        baseRevision: useVideoStudioStore.getState().graphRevision,
        clientMutationId: secureUuid(),
      });
      setAppliedMessage(`Applied ${result.nodeCount} nodes and ${result.edgeCount} edges to the canvas.`);
      await onApplied?.(result);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Storyboard apply failed.");
    } finally {
      setApplying(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="flex max-h-screen flex-col overflow-hidden sm:max-w-5xl">
        <DialogHeader>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-0 items-start gap-3">
              <span className="grid size-9 shrink-0 place-items-center rounded-md bg-accent-muted text-accent">
                <GitBranch className="size-4" />
              </span>
              <div className="min-w-0">
                <DialogTitle className="text-base font-semibold">AI Storyboard Builder</DialogTitle>
                <DialogDescription>
                  Generate shot prompts, preview the Video Studio graph, then apply nodes without starting clip
                  generation.
                </DialogDescription>
              </div>
            </div>
            <span
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium text-muted-foreground"
              data-testid="storyboard-spend-guard"
            >
              <WalletCards className="size-3.5" />
              No video credits spent
            </span>
          </div>
        </DialogHeader>

        <div
          className="grid min-h-0 flex-1 gap-4 overflow-y-auto lg:grid-cols-5 lg:overflow-hidden"
          data-testid="storyboard-builder-body"
        >
          <div className="min-h-0 pr-1 lg:col-span-3 lg:overflow-y-auto" data-testid="storyboard-shot-editor">
            <section className="grid gap-3 rounded-md border border-border bg-surface p-3 sm:grid-cols-2">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">Storyboard title</span>
                <Input
                  value={title}
                  onInput={(event) => {
                    markDirty();
                    setTitle(event.currentTarget.value);
                  }}
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">Platform</span>
                <select
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
                  value={selectedPlatform}
                  onChange={(event) => {
                    markDirty();
                    setSelectedPlatform(event.target.value as VideoPlatform);
                  }}
                >
                  {PLATFORM_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1.5 sm:col-span-2">
                <span className="text-xs font-medium text-muted-foreground">Objective</span>
                <Textarea
                  aria-label="Storyboard objective"
                  value={storyObjective}
                  onInput={(event) => {
                    markDirty();
                    setStoryObjective(event.currentTarget.value);
                  }}
                  placeholder="What should this video make the viewer understand or do?"
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">Duration</span>
                <Input
                  aria-label="Duration"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={targetDurationDraft}
                  onInput={(event) => updateTargetDuration(event.currentTarget.value)}
                  onBlur={commitTargetDuration}
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">Shot count</span>
                <Input
                  aria-label="Shot count"
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={shotCountDraft}
                  onInput={(event) => updateShotCount(event.currentTarget.value)}
                  onBlur={commitShotCount}
                />
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">Default model</span>
                <select
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
                  value={defaultModel}
                  onChange={(event) => updateDefaultModel(event.target.value)}
                >
                  {modelOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-muted-foreground">Keyframe/reference mode</span>
                <select
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground shadow-xs outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
                  value={frameMode}
                  onChange={(event) => {
                    markDirty();
                    setFrameMode(event.target.value as VideoStoryboardFrameMode);
                  }}
                >
                  {FRAME_MODE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            </section>

            <section className="mt-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-foreground">Shots</h3>
                  <p className="text-xs text-muted-foreground">Edit prompts before previewing the graph.</p>
                </div>
                <Button size="sm" variant="outline" onClick={addShot} disabled={shots.length >= 8}>
                  <Plus className="size-3.5" />
                  Add shot
                </Button>
              </div>

              {shots.map((shot, index) => (
                <article key={shot.id} className="rounded-md border border-border bg-background p-3 shadow-xs">
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <label className="min-w-0 flex-1 space-y-1.5">
                      <span className="text-xs font-medium text-muted-foreground">Shot title</span>
                      <Input
                        value={shot.title}
                        onInput={(event) => updateShot(index, { title: event.currentTarget.value })}
                      />
                    </label>
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      aria-label={`Remove shot ${index + 1}`}
                      onClick={() => removeShot(index)}
                      disabled={shots.length <= 1}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="space-y-1.5 sm:col-span-2">
                      <span className="text-xs font-medium text-muted-foreground">Prompt</span>
                      <Textarea
                        aria-label={`Shot ${index + 1} prompt`}
                        value={shot.prompt}
                        onInput={(event) => updateShot(index, { prompt: event.currentTarget.value })}
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-muted-foreground">First keyframe</span>
                      <Textarea
                        value={shot.firstKeyframePrompt}
                        onInput={(event) => updateShot(index, { firstKeyframePrompt: event.currentTarget.value })}
                      />
                    </label>
                    <label className="space-y-1.5">
                      <span className="text-xs font-medium text-muted-foreground">Last keyframe</span>
                      <Textarea
                        value={shot.lastKeyframePrompt}
                        onInput={(event) => updateShot(index, { lastKeyframePrompt: event.currentTarget.value })}
                      />
                    </label>
                    <label className="space-y-1.5 sm:col-span-2">
                      <span className="text-xs font-medium text-muted-foreground">Reference prompt</span>
                      <Textarea
                        value={shot.referencePrompt}
                        onInput={(event) => updateShot(index, { referencePrompt: event.currentTarget.value })}
                      />
                    </label>
                  </div>
                </article>
              ))}
            </section>
          </div>

          <aside className="flex min-h-0 flex-col gap-3 rounded-md border border-border bg-surface p-3 lg:col-span-2 lg:overflow-y-auto">
            <div>
              <h3 className="text-sm font-semibold text-foreground">Preview</h3>
              <p className="text-xs leading-snug text-muted-foreground">
                Preview returns the graph plan and compatibility notes before anything is saved.
              </p>
            </div>

            <div className="rounded-md border border-border bg-background p-3">
              {preview ? (
                <div className="space-y-3">
                  <GraphSummary summary={preview.summary} durationSeconds={targetDuration} />
                  <div className="space-y-2">
                    <div className="text-xs font-medium text-muted-foreground">Model compatibility notes</div>
                    <ul className="space-y-2">
                      {(preview.summary.compatibilityNotes.length > 0
                        ? preview.summary.compatibilityNotes
                        : ["Selected model inputs are compatible with this storyboard."]
                      ).map((note) => (
                        <li key={note} className="flex gap-2 text-xs leading-snug text-foreground">
                          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-accent" />
                          <span>{note}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              ) : (
                <div className="flex min-h-32 flex-col items-center justify-center rounded-md border border-dashed border-border px-4 text-center">
                  <Sparkles className="mb-2 size-4 text-muted-foreground" />
                  <p className="text-sm font-medium text-foreground">No preview yet</p>
                  <p className="text-xs leading-snug text-muted-foreground">
                    Fill the objective and preview the storyboard graph before applying it.
                  </p>
                </div>
              )}
            </div>

            {error ? (
              <div className="flex gap-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                <AlertCircle className="size-4 shrink-0" />
                <span>{error}</span>
              </div>
            ) : null}
            {draftMessage ? (
              <div className="flex gap-2 rounded-md border border-border bg-background p-3 text-xs text-foreground">
                <Sparkles className="size-4 shrink-0 text-accent" />
                <span>{draftMessage}</span>
              </div>
            ) : null}
            {appliedMessage ? (
              <div className="flex gap-2 rounded-md border border-border bg-background p-3 text-xs text-foreground">
                <CheckCircle2 className="size-4 shrink-0 text-accent" />
                <span>{appliedMessage}</span>
              </div>
            ) : null}

            <div className="mt-auto space-y-2">
              <Button
                className="w-full"
                type="button"
                variant="outline"
                disabled={!canDraft || drafting}
                onClick={() => void handleDraft()}
                data-testid="storyboard-draft"
              >
                {drafting ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                Generate Shot Plan
              </Button>
              <Button
                className="w-full"
                type="button"
                variant="secondary"
                disabled={!canPreview || previewing}
                onClick={() => void handlePreview()}
                data-testid="storyboard-preview"
              >
                {previewing ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />}
                Preview Storyboard
              </Button>
              <Button
                className="w-full"
                type="button"
                disabled={!canApply || applying}
                onClick={() => void handleApply()}
                data-testid="storyboard-apply"
              >
                {applying ? <Loader2 className="size-3.5 animate-spin" /> : <GitBranch className="size-3.5" />}
                Apply to Canvas
              </Button>
              <div
                className={cn(
                  "rounded-md border border-border bg-background px-3 py-2 text-xs leading-snug text-muted-foreground",
                  preview && "text-foreground",
                )}
              >
                AI drafts text only. Preview and apply create the graph. Run video nodes from the canvas when ready.
              </div>
            </div>
          </aside>
        </div>
      </DialogContent>
    </Dialog>
  );
}
