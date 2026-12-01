import { CheckCircle2, Circle, ClipboardCheck } from "lucide-react";
import { useMemo, useState } from "react";
import type { VideoAspectRatio, VideoPlatform, VideoQualityReport } from "../../api/video-studio";
import {
  VIDEO_PRODUCTION_PHASE_META,
  VIDEO_PRODUCTION_PHASES,
  type VideoProductionPhase,
} from "../../lib/video-production-pipeline";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { VideoQualityReportPanel } from "./VideoQualityReport";

interface LocalReviewInput {
  platform: VideoPlatform | string;
  aspectRatio: VideoAspectRatio | string;
  durationTargetSeconds: number;
  durationSeconds: number | null;
  clipCount: number;
  objective: string | null;
  brandNotes: string | null;
}

export interface VideoProductionPanelProps extends LocalReviewInput {
  persistedReport?: VideoQualityReport | null;
  className?: string;
}

const PHASE_STATUS: Record<VideoProductionPhase, "complete" | "active" | "pending"> = {
  research: "complete",
  scriptwriting: "complete",
  visual_direction: "complete",
  scene_generation: "complete",
  video_assembly: "active",
  quality_review: "pending",
};

function finding(status: "OK" | "NEEDS_WORK", rationale: string) {
  return { status, rationale };
}

function hasText(value: string | null): boolean {
  return value != null && value.trim().length > 0;
}

function expectedAspectRatios(platform: string): readonly string[] {
  switch (platform) {
    case "tiktok":
    case "instagram_reels":
      return ["9:16"];
    case "instagram_feed":
      return ["1:1", "4:5"];
    case "facebook_feed":
      return ["1:1", "4:5", "16:9"];
    case "youtube_preroll":
      return ["16:9"];
    case "linkedin":
      return ["1:1", "4:5", "16:9"];
    case "universal":
      return ["9:16", "16:9", "1:1", "4:5"];
    default:
      return [];
  }
}

function secondsLabel(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "unknown duration" : `${Math.round(value * 10) / 10}s`;
}

export function buildLocalVideoQualityReport(input: LocalReviewInput): VideoQualityReport {
  const objectivePresent = hasText(input.objective);
  const brandNotesPresent = hasText(input.brandNotes);
  const duration = input.durationSeconds;
  const durationKnown = duration != null && Number.isFinite(duration);
  const expectedRatios = expectedAspectRatios(input.platform);
  const aspectFits = expectedRatios.length === 0 || expectedRatios.includes(input.aspectRatio);
  const durationFits =
    durationKnown &&
    duration >= 3 &&
    duration <= Math.max(input.durationTargetSeconds + 3, input.durationTargetSeconds * 1.2);

  const report: VideoQualityReport = {
    hook:
      input.clipCount > 0 && durationKnown && duration >= 3
        ? finding("OK", "Local check: playable footage is long enough to carry a first-3-second hook.")
        : finding("NEEDS_WORK", "Add at least one exported clip with 3+ seconds before judging the hook."),
    messageClarity: objectivePresent
      ? finding("OK", "Local check: the objective gives the muted viewer a clear message target.")
      : finding("NEEDS_WORK", "Add an objective or on-screen message so the video is clear without sound."),
    visualConsistency:
      input.clipCount <= 1 || brandNotesPresent
        ? finding("OK", "Local check: the sequence has a single shot or style notes to anchor continuity.")
        : finding("NEEDS_WORK", "Add brand/style notes or reduce shot drift so the clips feel coherent."),
    cta: objectivePresent
      ? finding("OK", "Local check: the objective supplies a next action for the final frame or caption.")
      : finding("NEEDS_WORK", "Add a clear CTA, next action, or learning goal."),
    platformCompliance:
      aspectFits && durationFits
        ? finding("OK", `Local check: ${input.aspectRatio}, ${secondsLabel(duration)} fits the target.`)
        : finding(
            "NEEDS_WORK",
            `Expected ${expectedRatios.join(" or ") || "a supported aspect"} and about ${
              input.durationTargetSeconds
            }s; got ${input.aspectRatio}, ${secondsLabel(duration)}.`,
          ),
    safeZones:
      objectivePresent && brandNotesPresent
        ? finding("OK", "Local check: message and brand guardrails are present; keep key text centered.")
        : finding("NEEDS_WORK", "Add text/brand guardrails so safe-zone placement can be checked."),
    requiredContent: {
      status: "UNVERIFIED",
      rationale: "Metadata checks do not inspect rendered subjects or exact on-screen text.",
    },
    requestedMotion: {
      status: "UNVERIFIED",
      rationale: "Metadata checks do not inspect motion across rendered frames.",
    },
    continuity: {
      status: "UNVERIFIED",
      rationale: "Metadata checks do not inspect visual continuity between rendered shots.",
    },
    confidence: 0,
    overallVerdict: "PASS",
    summary: "",
    reviewMode: "metadata",
    evidenceFrames: [],
  };

  report.overallVerdict = [
    report.hook,
    report.messageClarity,
    report.visualConsistency,
    report.cta,
    report.platformCompliance,
    report.safeZones,
  ].some((value) => value.status === "NEEDS_WORK")
    ? "NEEDS_WORK"
    : "PASS";
  report.summary =
    report.overallVerdict === "PASS"
      ? "Local automated checks passed all metadata-based review points."
      : "Local automated checks found setup issues to resolve before final QA.";
  return report;
}

export function VideoProductionPanel({
  platform,
  aspectRatio,
  durationTargetSeconds,
  durationSeconds,
  clipCount,
  objective,
  brandNotes,
  persistedReport = null,
  className,
}: VideoProductionPanelProps) {
  const [localReport, setLocalReport] = useState<VideoQualityReport | null>(null);
  const reviewInput = useMemo(
    () => ({ platform, aspectRatio, durationTargetSeconds, durationSeconds, clipCount, objective, brandNotes }),
    [platform, aspectRatio, durationTargetSeconds, durationSeconds, clipCount, objective, brandNotes],
  );
  const report = persistedReport ?? localReport;
  const sourceLabel = persistedReport
    ? persistedReport.reviewMode === "visual"
      ? "Frame-backed visual review"
      : persistedReport.reviewMode === "unverified"
        ? "Visual review unavailable"
        : "Persisted metadata checks"
    : localReport
      ? "Local metadata checks"
      : undefined;

  return (
    <section
      className={cn("flex flex-col gap-3 border-b border-border bg-white px-4 py-4", className)}
      aria-label="Video production pipeline"
    >
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-text-primary">Production pipeline</h2>
          <p className="mt-0.5 text-xs text-text-muted">video_production</p>
        </div>
        <Button size="sm" variant="secondary" onClick={() => setLocalReport(buildLocalVideoQualityReport(reviewInput))}>
          <ClipboardCheck className="size-4" />
          Run metadata checks
        </Button>
      </header>

      <ol className="flex flex-col gap-2">
        {VIDEO_PRODUCTION_PHASES.map((phase) => {
          const meta = VIDEO_PRODUCTION_PHASE_META[phase];
          const status = PHASE_STATUS[phase];
          const done = status === "complete";
          return (
            <li key={phase} className="grid grid-cols-[18px_1fr] gap-2 text-xs">
              {done ? (
                <CheckCircle2 className="mt-0.5 size-3.5 text-success" aria-hidden="true" />
              ) : (
                <Circle
                  className={cn("mt-0.5 size-3.5", status === "active" ? "text-accent" : "text-text-muted")}
                  aria-hidden="true"
                />
              )}
              <div className="min-w-0">
                <p className="font-medium text-text-primary">{meta.label}</p>
                <p className="line-clamp-2 text-text-muted">{meta.purpose}</p>
              </div>
            </li>
          );
        })}
      </ol>

      {report ? <VideoQualityReportPanel report={report} {...(sourceLabel ? { sourceLabel } : {})} /> : null}
    </section>
  );
}
