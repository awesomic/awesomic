import { ArrowLeft, Loader2, Monitor } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { VideoAspectRatio } from "@/api/video-studio";
import { CheckIcon, ExclamationTriangleIcon } from "@/components/icons";
import {
  Button,
  Field,
  FieldContent,
  FieldDescription,
  FieldLabel,
  FieldTitle,
  Label,
  RadioGroup,
  RadioGroupItem,
  Textarea,
  ToggleGroup,
  ToggleGroupItem,
} from "@/components/ui";
import { DurationSecondsField } from "@/components/video-studio/DurationSecondsField";
import { cn } from "@/lib/utils";
import { PLATFORM_PRESET_LIST, resolutionForAspect } from "@/lib/video-platform-presets";
import {
  applyPlatform,
  clampDuration,
  deriveInitialSettings,
  finalizeSettings,
  MAX_DURATION_SECONDS,
  MIN_DURATION_SECONDS,
  type VideoSetupInitialValues,
  type VideoSetupSettings,
} from "./video-studio-setup-utils";

export interface VideoStudioSetupProps {
  /** Prefill — a resumed setup keeps the user's earlier platform / overrides. */
  initialValues?: VideoSetupInitialValues;
  /** Setup confirmed — the host owns persistence and the API call. */
  onComplete: (settings: VideoSetupSettings) => void;
  /** Skip pressed — the host applies `universal` defaults itself. */
  onSkip: () => void;
  /** Back pressed — the host decides where back leads. Omitted, no Back button. */
  onBack?: () => void;
  /** The host is creating the project from these settings. */
  submitting?: boolean;
  /** The host's last create failure, shown under the actions. */
  error?: string | null;
  className?: string;
}

const ASPECT_RATIOS: readonly VideoAspectRatio[] = ["9:16", "16:9", "1:1", "4:5"];

const ASPECT_LABELS: Record<VideoAspectRatio, string> = {
  "9:16": "Vertical",
  "16:9": "Landscape",
  "1:1": "Square",
  "4:5": "Portrait",
};

const DURATION_PRESETS = [10, 15, 30, 60] as const;

export function VideoStudioSetup({
  initialValues,
  onComplete,
  onSkip,
  onBack,
  submitting = false,
  error = null,
  className,
}: VideoStudioSetupProps) {
  const [settings, setSettings] = useState<VideoSetupSettings>(() => deriveInitialSettings(initialValues));
  const fieldId = useId();

  const activePreset = useMemo(
    () => PLATFORM_PRESET_LIST.find((preset) => preset.platform === settings.platform) ?? null,
    [settings.platform],
  );
  const resolution = resolutionForAspect(settings.aspectRatio);

  return (
    <div className={cn("flex w-full flex-col gap-6", className)}>
      {onBack ? (
        <Button variant="ghost" size="sm" className="-mb-1 -ml-2 gap-2 self-start" onClick={onBack}>
          <ArrowLeft className="size-4" />
          Back
        </Button>
      ) : null}
      <header>
        <h2 className="font-heading text-2xl font-semibold text-foreground">Set up your video</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Pick where this video will run — we preset the format for you. Everything here is optional and can be changed
          later.
        </p>
      </header>

      <section>
        <div className="space-y-2">
          <Label id={`${fieldId}-platform-label`}>Target platform</Label>
          <RadioGroup
            aria-labelledby={`${fieldId}-platform-label`}
            value={settings.platform}
            onValueChange={(platform) =>
              setSettings((current) => applyPlatform(current, platform as VideoSetupSettings["platform"]))
            }
            className="grid-cols-2 sm:grid-cols-3"
          >
            {PLATFORM_PRESET_LIST.map((preset) => (
              <FieldLabel key={preset.platform} htmlFor={`${fieldId}-platform-${preset.platform}`}>
                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldTitle>{preset.label}</FieldTitle>
                    <FieldDescription className="tabular-nums">
                      {preset.aspectRatio} · {preset.durationSeconds}s
                    </FieldDescription>
                  </FieldContent>
                  <RadioGroupItem value={preset.platform} id={`${fieldId}-platform-${preset.platform}`} />
                </Field>
              </FieldLabel>
            ))}
          </RadioGroup>
        </div>
        {activePreset ? (
          <p className="mt-3 flex items-start gap-2 rounded-md bg-muted px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            <Monitor className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{activePreset.notes}</span>
          </p>
        ) : null}
      </section>

      <section>
        <div className="space-y-2">
          <Label id={`${fieldId}-aspect-label`}>Aspect ratio</Label>
          <RadioGroup
            aria-labelledby={`${fieldId}-aspect-label`}
            value={settings.aspectRatio}
            onValueChange={(ratio) =>
              setSettings((current) => ({ ...current, aspectRatio: ratio as VideoAspectRatio }))
            }
            className="grid-cols-2 sm:grid-cols-4"
          >
            {ASPECT_RATIOS.map((ratio) => (
              <FieldLabel key={ratio} htmlFor={`${fieldId}-aspect-${ratio}`}>
                <Field orientation="horizontal">
                  <FieldContent>
                    <FieldTitle className="tabular-nums">{ratio}</FieldTitle>
                    <FieldDescription>{ASPECT_LABELS[ratio]}</FieldDescription>
                  </FieldContent>
                  <RadioGroupItem value={ratio} id={`${fieldId}-aspect-${ratio}`} />
                </Field>
              </FieldLabel>
            ))}
          </RadioGroup>
        </div>
        <FieldDescription className="mt-3">
          Renders at {resolution.width}×{resolution.height}.
        </FieldDescription>
      </section>

      <section>
        <div className="space-y-2">
          <Label id={`${fieldId}-duration-label`}>Duration</Label>
          <div className="flex flex-wrap items-center gap-3">
            <ToggleGroup
              type="single"
              variant="outline"
              spacing={0}
              aria-labelledby={`${fieldId}-duration-label`}
              value={String(settings.durationSeconds)}
              onValueChange={(value) => {
                if (!value) return;
                setSettings((current) => ({ ...current, durationSeconds: Number(value) }));
              }}
            >
              {DURATION_PRESETS.map((value, index) => (
                <ToggleGroupItem
                  key={value}
                  value={String(value)}
                  aria-label={`${value} seconds`}
                  className={cn("tabular-nums", index > 0 && "border-l-0!")}
                >
                  {value}s
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <div className="flex items-center gap-2">
              <Label htmlFor={`${fieldId}-duration`} className="shrink-0">
                Custom
              </Label>
              <DurationSecondsField
                id={`${fieldId}-duration`}
                min={MIN_DURATION_SECONDS}
                max={MAX_DURATION_SECONDS}
                value={settings.durationSeconds}
                onChange={(e) =>
                  setSettings((current) => ({
                    ...current,
                    durationSeconds: Number(e.target.value) || current.durationSeconds,
                  }))
                }
                onBlur={() =>
                  setSettings((current) => ({ ...current, durationSeconds: clampDuration(current.durationSeconds) }))
                }
              />
            </div>
          </div>
        </div>
      </section>

      <Field>
        <FieldLabel htmlFor={`${fieldId}-objective`}>Objective (optional)</FieldLabel>
        <Textarea
          id={`${fieldId}-objective`}
          value={settings.objective}
          onChange={(e) => setSettings((current) => ({ ...current, objective: e.target.value }))}
          placeholder="What should this video achieve? e.g. drive sign-ups for the spring launch."
          rows={2}
          maxLength={500}
        />
      </Field>

      <Field>
        <FieldLabel htmlFor={`${fieldId}-brand`}>Brand notes (optional)</FieldLabel>
        <Textarea
          id={`${fieldId}-brand`}
          value={settings.brandNotes}
          onChange={(e) => setSettings((current) => ({ ...current, brandNotes: e.target.value }))}
          placeholder="Tone, colors, fonts, or anything the video should stay consistent with."
          rows={2}
          maxLength={500}
        />
      </Field>

      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" onClick={onSkip}>
          Skip for now
        </Button>
        <Button onClick={() => onComplete(finalizeSettings(settings))}>
          <CheckIcon className="size-4" />
          Continue
        </Button>
      </div>

      {submitting ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" />
          Creating project…
        </p>
      ) : null}
      {error ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
        >
          <ExclamationTriangleIcon className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">{error}</span>
        </div>
      ) : null}
    </div>
  );
}
