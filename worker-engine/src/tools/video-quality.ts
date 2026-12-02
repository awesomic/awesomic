import Anthropic from "@anthropic-ai/sdk";
import { recordStudioProviderSpend } from "@/monitoring/studio-provider-spend.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";

const MODEL = "claude-sonnet-4-6";
const MAX_OUTPUT_TOKENS = 1024;
const DEFAULT_TIMEOUT_MS = 60_000;

/** `OK` remains readable for persisted legacy reports; new visual reviews emit `PASS`. */
export type FindingStatus = "PASS" | "OK" | "NEEDS_WORK" | "UNVERIFIED";
export type OverallVerdict = "PASS" | "NEEDS_WORK" | "FAILED";
export type VideoReviewMode = "metadata" | "visual" | "unverified";
export const MIN_VISUAL_PASS_CONFIDENCE = 0.7;
export const MIN_VISUAL_EVIDENCE_FRAMES = 5;

export interface VideoReviewEvidenceFrame {
  at_seconds: number;
}

export interface QualityFinding {
  status: FindingStatus;
  rationale: string;
}

export interface VideoQualityReport {
  hook: QualityFinding;
  message_clarity: QualityFinding;
  visual_consistency: QualityFinding;
  cta: QualityFinding;
  platform_compliance: QualityFinding;
  safe_zones: QualityFinding;
  required_content: QualityFinding;
  requested_motion: QualityFinding;
  continuity: QualityFinding;
  confidence: number;
  overall_verdict: OverallVerdict;
  summary: string;
  review_mode: VideoReviewMode;
  evidence_frames: VideoReviewEvidenceFrame[];
}

export const QUALITY_CRITERIA = [
  "hook",
  "message_clarity",
  "visual_consistency",
  "cta",
  "platform_compliance",
  "safe_zones",
  "required_content",
  "requested_motion",
  "continuity",
] as const;
export type QualityCriterion = (typeof QUALITY_CRITERIA)[number];

const METADATA_CRITERIA = QUALITY_CRITERIA.slice(0, 6);
const VISUAL_SEMANTIC_CRITERIA = ["required_content", "requested_motion", "continuity"] as const;

export interface VideoQualityInput {
  platform: string;
  aspectRatio: string;
  durationSeconds: number | null;
  targetDurationSeconds: number;
  clipCount: number;
  brandNotes: string | null;
  objective: string | null;
  /** Concrete subjects, exact copy, and requested temporal behavior from the creative brief/node prompts. */
  requiredContent?: string | null;
}

export interface SampledFrame {
  mediaType: "image/jpeg" | "image/png" | "image/webp";
  dataBase64: string;
  atSeconds: number;
}

export interface AnthropicLike {
  messages: {
    create: (args: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;
  };
}

export interface ScoreVideoQualityOptions {
  apiKey?: string;
  client?: AnthropicLike;
  model?: string;
  mode?: "deterministic" | "ai";
  timeoutMs?: number;
  /** Sampled stills (hook frame, mid, end). Absent → text-only heuristic review. */
  frames?: SampledFrame[];
}

const SYSTEM_PROMPT = [
  "You are a short-form video quality reviewer for Reels, TikTok, Shorts, feed, and product video cuts.",
  "Score the video against EXACTLY these nine criteria. Each status must be PASS, NEEDS_WORK, or UNVERIFIED with a one-sentence rationale grounded in the attached frames:",
  "- hook: do the first ~3 seconds grab attention?",
  "- message_clarity: is the core message clear WITHOUT audio (most feeds autoplay muted)?",
  "- visual_consistency: do the clips look like one coherent video (style, palette, subject)?",
  "- cta: If the objective implies conversion, is there a clear call to action? Otherwise, is the next action or objective clear?",
  "- platform_compliance: do the duration and aspect ratio fit the target platform?",
  "- safe_zones: is important text/visual content kept clear of platform UI overlays (top/bottom safe zones)?",
  "- required_content: identify whether every prompt-required subject/object is visible and whether every required word is visibly legible and exact. Name the text/subject you actually saw; do not merely say it matches.",
  "- requested_motion: identify whether the requested motion or change over time is visibly demonstrated by meaningful differences between at least three non-adjacent frames. Name the observed change.",
  "- continuity: identify whether subject identity, styling, and scene state remain coherent across adjacent shots; call out any unexplained jump.",
  "Use UNVERIFIED whenever the request or attached frames do not provide enough evidence for a claim. Never turn missing evidence into PASS.",
  "Compare non-adjacent frames. A static appearance in one frame does not prove motion.",
  "Never infer that the brief was followed from metadata, prompt text, or the existence of an asset.",
  "Give confidence from 0 to 1 for the visual judgment.",
  "Then give overall_verdict: PASS only when every criterion is PASS and confidence is at least 0.7; NEEDS_WORK when visible evidence contradicts the request; FAILED when any required claim is UNVERIFIED.",
  "This is a heuristic check, not certification — be specific and concise.",
  "Output ONLY a single JSON object, no markdown fence, no prose. Schema:",
  '{"hook":{"status":"PASS|NEEDS_WORK|UNVERIFIED","rationale":"…"}, "message_clarity":{…}, "visual_consistency":{…}, "cta":{…}, "platform_compliance":{…}, "safe_zones":{…}, "required_content":{…}, "requested_motion":{…}, "continuity":{…}, "confidence":0.0, "overall_verdict":"PASS|NEEDS_WORK|FAILED", "summary":"one sentence"}',
].join("\n");

function buildUserText(input: VideoQualityInput, framesNote?: string): string {
  const dur = input.durationSeconds == null ? "unknown" : `${input.durationSeconds.toFixed(1)}s`;
  return [
    "Final short-form video cut to review:",
    `- platform: ${input.platform}`,
    `- aspect_ratio: ${input.aspectRatio}`,
    `- duration: ${dur} (target ${input.targetDurationSeconds}s)`,
    `- clip_count: ${input.clipCount}`,
    `- objective: ${input.objective ?? "(none provided)"}`,
    `- brand_notes: ${input.brandNotes ?? "(none provided)"}`,
    `- required_content: ${input.requiredContent ?? "(none provided)"}`,
    framesNote ?? "",
    "Score it against the nine criteria and return the JSON object.",
  ]
    .filter(Boolean)
    .join("\n");
}

function isFinding(raw: unknown): raw is QualityFinding {
  if (!raw || typeof raw !== "object") return false;
  const f = raw as Record<string, unknown>;
  return (
    (f.status === "PASS" || f.status === "OK" || f.status === "NEEDS_WORK" || f.status === "UNVERIFIED") &&
    typeof f.rationale === "string" &&
    f.rationale.trim().length > 0
  );
}

function finding(status: FindingStatus, rationale: string): QualityFinding {
  return { status, rationale };
}

function unverifiedFinding(rationale: string): QualityFinding {
  return finding("UNVERIFIED", rationale);
}

function hasText(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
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

function platformLabel(platform: string): string {
  return platform.replace(/_/g, " ");
}

function secondsLabel(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "unknown duration" : `${Math.round(value * 10) / 10}s`;
}

export function reviewVideoQualityDeterministic(input: VideoQualityInput): VideoQualityReport {
  const objectivePresent = hasText(input.objective);
  const brandNotesPresent = hasText(input.brandNotes);
  const hasClips = input.clipCount > 0;
  const duration = input.durationSeconds;
  const durationKnown = duration != null && Number.isFinite(duration);
  const expectedRatios = expectedAspectRatios(input.platform);
  const aspectFits = expectedRatios.length === 0 || expectedRatios.includes(input.aspectRatio);
  const durationFits =
    durationKnown &&
    duration >= 3 &&
    duration <= Math.max(input.targetDurationSeconds + 3, input.targetDurationSeconds * 1.2);

  const report: VideoQualityReport = {
    hook:
      hasClips && durationKnown && duration >= 3
        ? finding("OK", "Automated check: the cut has playable footage long enough to carry a first-3-second hook.")
        : finding("NEEDS_WORK", "Add at least one exported clip with 3+ seconds before judging the opening hook."),
    message_clarity: objectivePresent
      ? finding("OK", "Automated check: the project objective gives the muted viewer a clear message target.")
      : finding("NEEDS_WORK", "Add an objective or on-screen message so the cut is understandable without sound."),
    visual_consistency:
      input.clipCount <= 1 || brandNotesPresent
        ? finding("OK", "Automated check: the sequence has a single shot or brand/style notes to anchor continuity.")
        : finding("NEEDS_WORK", "Add brand/style notes or reduce shot drift so multiple clips feel like one video."),
    cta: objectivePresent
      ? finding("OK", "Automated check: the objective supplies a next action for the final frame or caption.")
      : finding("NEEDS_WORK", "Add a clear next action, CTA, or learning goal before export review."),
    platform_compliance:
      aspectFits && durationFits
        ? finding(
            "OK",
            `Automated check: ${input.aspectRatio}, ${secondsLabel(duration)} fits ${platformLabel(input.platform)} target settings.`,
          )
        : finding(
            "NEEDS_WORK",
            `Expected ${expectedRatios.join(" or ") || "a supported aspect"} and about ${
              input.targetDurationSeconds
            }s; got ${input.aspectRatio}, ${secondsLabel(duration)}.`,
          ),
    safe_zones:
      objectivePresent && brandNotesPresent
        ? finding(
            "OK",
            "Automated check: message and brand guardrails are present; keep key text in the center safe area.",
          )
        : finding(
            "NEEDS_WORK",
            "Add text/brand guardrails so safe-zone placement can be checked against platform overlays.",
          ),
    required_content: unverifiedFinding("Metadata checks do not inspect rendered subjects or exact on-screen text."),
    requested_motion: unverifiedFinding("Metadata checks do not inspect motion across rendered frames."),
    continuity: unverifiedFinding("Metadata checks do not inspect visual continuity between rendered shots."),
    confidence: 0,
    overall_verdict: "PASS",
    summary: "",
    review_mode: "metadata",
    evidence_frames: [],
  };

  report.overall_verdict = METADATA_CRITERIA.some((key) => report[key].status === "NEEDS_WORK") ? "NEEDS_WORK" : "PASS";
  report.summary =
    report.overall_verdict === "PASS"
      ? "Automated deterministic review passed all metadata-based checks."
      : "Automated deterministic review found metadata or setup issues to resolve before final QA.";
  return report;
}

export function parseVideoQualityReport(raw: unknown): VideoQualityReport | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  for (const key of METADATA_CRITERIA) {
    if (!isFinding(r[key])) return null;
  }
  for (const key of VISUAL_SEMANTIC_CRITERIA) {
    if (r[key] !== undefined && !isFinding(r[key])) return null;
  }
  if (
    r.confidence !== undefined &&
    (typeof r.confidence !== "number" || !Number.isFinite(r.confidence) || r.confidence < 0 || r.confidence > 1)
  ) {
    return null;
  }
  if (
    r.review_mode !== undefined &&
    r.review_mode !== "visual" &&
    r.review_mode !== "unverified" &&
    r.review_mode !== "metadata"
  ) {
    return null;
  }
  if (
    r.evidence_frames !== undefined &&
    (!Array.isArray(r.evidence_frames) ||
      !r.evidence_frames.every((frame) => {
        if (!frame || typeof frame !== "object") return false;
        const atSeconds = (frame as Record<string, unknown>).at_seconds;
        return typeof atSeconds === "number" && Number.isFinite(atSeconds) && atSeconds >= 0;
      }))
  ) {
    return null;
  }
  if (r.overall_verdict !== "PASS" && r.overall_verdict !== "NEEDS_WORK" && r.overall_verdict !== "FAILED") return null;
  if (typeof r.summary !== "string") return null;
  const report: VideoQualityReport = {
    hook: r.hook as QualityFinding,
    message_clarity: r.message_clarity as QualityFinding,
    visual_consistency: r.visual_consistency as QualityFinding,
    cta: r.cta as QualityFinding,
    platform_compliance: r.platform_compliance as QualityFinding,
    safe_zones: r.safe_zones as QualityFinding,
    required_content: isFinding(r.required_content)
      ? r.required_content
      : unverifiedFinding("This stored report predates explicit requested-content verification."),
    requested_motion: isFinding(r.requested_motion)
      ? r.requested_motion
      : unverifiedFinding("This stored report predates explicit motion verification."),
    continuity: isFinding(r.continuity)
      ? r.continuity
      : unverifiedFinding("This stored report predates explicit continuity verification."),
    confidence:
      typeof r.confidence === "number" && Number.isFinite(r.confidence) && r.confidence >= 0 && r.confidence <= 1
        ? r.confidence
        : 0,
    overall_verdict: r.overall_verdict,
    summary: r.summary,
    review_mode:
      r.review_mode === "visual" || r.review_mode === "unverified" || r.review_mode === "metadata"
        ? r.review_mode
        : "metadata",
    evidence_frames: Array.isArray(r.evidence_frames)
      ? r.evidence_frames.flatMap((frame) => {
          if (!frame || typeof frame !== "object") return [];
          const atSeconds = (frame as Record<string, unknown>).at_seconds;
          return typeof atSeconds === "number" && Number.isFinite(atSeconds) && atSeconds >= 0
            ? [{ at_seconds: atSeconds }]
            : [];
        })
      : [],
  };
  return normalizeVisualReport(report);
}

function normalizeVisualReport(report: VideoQualityReport): VideoQualityReport {
  if (report.review_mode === "metadata") return report;
  if (report.review_mode === "unverified") return { ...report, overall_verdict: "FAILED" };

  const distinctEvidenceFrames = new Set(report.evidence_frames.map((frame) => frame.at_seconds)).size;
  const unverified = QUALITY_CRITERIA.filter((key) => report[key].status === "UNVERIFIED");
  if (distinctEvidenceFrames < MIN_VISUAL_EVIDENCE_FRAMES || unverified.length > 0) {
    const reason =
      distinctEvidenceFrames < MIN_VISUAL_EVIDENCE_FRAMES
        ? `fewer than ${MIN_VISUAL_EVIDENCE_FRAMES} distinct rendered frames were available`
        : `${unverified.join(", ")} could not be verified`;
    return {
      ...report,
      overall_verdict: "FAILED",
      summary: `Visual review could not verify the request because ${reason}.`,
    };
  }
  if (report.confidence < MIN_VISUAL_PASS_CONFIDENCE) {
    return {
      ...report,
      overall_verdict: "FAILED",
      summary: `Visual review confidence ${report.confidence.toFixed(2)} is below the ${MIN_VISUAL_PASS_CONFIDENCE.toFixed(2)} release threshold.`,
    };
  }
  if (QUALITY_CRITERIA.some((key) => report[key].status === "NEEDS_WORK")) {
    return { ...report, overall_verdict: report.overall_verdict === "FAILED" ? "FAILED" : "NEEDS_WORK" };
  }
  return report;
}

export function failedReport(reason: string): VideoQualityReport {
  const finding: QualityFinding = { status: "UNVERIFIED", rationale: "Not evaluated — review failed." };
  return {
    hook: finding,
    message_clarity: finding,
    visual_consistency: finding,
    cta: finding,
    platform_compliance: finding,
    safe_zones: finding,
    required_content: finding,
    requested_motion: finding,
    continuity: finding,
    confidence: 0,
    overall_verdict: "FAILED",
    summary: reason.slice(0, 500),
    review_mode: "unverified",
    evidence_frames: [],
  };
}

function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf("{");
    const end = body.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) throw new Error("no JSON object in model output");
    return JSON.parse(body.slice(start, end + 1));
  }
}

export async function scoreVideoQuality(
  input: VideoQualityInput,
  opts: ScoreVideoQualityOptions = {},
): Promise<VideoQualityReport> {
  if (!opts.client && opts.mode !== "ai") {
    return reviewVideoQualityDeterministic(input);
  }

  try {
    const frames = opts.frames ?? [];
    if (opts.mode === "ai" && frames.length < MIN_VISUAL_EVIDENCE_FRAMES) {
      return failedReport(
        `Visual review requires at least ${MIN_VISUAL_EVIDENCE_FRAMES} sampled frames with temporal evidence.`,
      );
    }
    const client: AnthropicLike =
      opts.client ??
      new Anthropic({
        apiKey: opts.apiKey ?? serverProviderKey("anthropic") ?? "",
        timeout: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });

    const userBlocks: Anthropic.ContentBlockParam[] = [];
    for (const [index, frame] of frames.entries()) {
      userBlocks.push({ type: "text", text: `Frame ${index + 1} at ${frame.atSeconds.toFixed(3)}s` });
      userBlocks.push({
        type: "image",
        source: { type: "base64", media_type: frame.mediaType, data: frame.dataBase64 },
      });
    }
    userBlocks.push({
      type: "text",
      text: buildUserText(
        input,
        frames.length > 0 ? `- frames: ${frames.length} stills attached (in playback order)` : undefined,
      ),
    });

    const model = opts.model ?? MODEL;
    const response = await client.messages.create({
      model,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: userBlocks }],
    });
    void recordStudioProviderSpend({ source: "video_review", model, usage: response.usage });

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim();

    const report = parseVideoQualityReport(extractJson(text));
    if (!report) return failedReport("Model returned a malformed quality report.");
    if (frames.length < MIN_VISUAL_EVIDENCE_FRAMES) return report;
    return normalizeVisualReport({
      ...report,
      review_mode: "visual",
      evidence_frames: frames.map((frame) => ({ at_seconds: frame.atSeconds })),
    });
  } catch (err) {
    return failedReport(err instanceof Error ? err.message : String(err));
  }
}
