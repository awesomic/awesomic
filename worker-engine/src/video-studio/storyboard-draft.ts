import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import { isBrokerResponseFailure, parseBrokerResponseBody, readableResponseBody } from "../tools/broker-response.ts";
import { getVideoModelCapabilities } from "../tools/imagegen/video-model-capabilities.ts";
import { VIDEO_DURATION_BOUNDS_SECONDS } from "../tools/imagegen/video-model-limits.ts";

export type VideoStoryboardFrameMode = "keyframes" | "reference" | "keyframes_and_reference";

export interface VideoStoryboardDraftInput {
  title: string;
  objective: string;
  platform: string;
  durationSeconds: number;
  shotCount: number;
  defaultModel?: string;
  frameMode: VideoStoryboardFrameMode;
  brandNotes?: string | null;
}

export interface VideoStoryboardDraftShot {
  title: string;
  prompt: string;
  firstKeyframePrompt?: string;
  lastKeyframePrompt?: string;
  referencePrompt?: string;
  model?: string;
  seconds?: number;
}

export interface VideoStoryboardDraftResult {
  model: string;
  shots: VideoStoryboardDraftShot[];
  note: string;
}

interface DraftConfig {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface DraftParseOptions {
  fallbackModel?: string;
}

const DEFAULT_STORYBOARD_MODEL = "openai/gpt-4o-mini";
const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_TIMEOUT_MS = 45_000;
/**
 * Drafts cap shots at 8s so the Veo tier can render them, but the floor has to
 * come from the catalog: `optionalShotSeconds` rejects anything shorter, and a
 * draft this module cannot re-parse is a draft the user cannot apply.
 */
const MAX_SHOT_SECONDS = 8;
const [MIN_SHOT_SECONDS] = VIDEO_DURATION_BOUNDS_SECONDS;

export function storyboardDraftModelFromEnv(env: Record<string, string | undefined> = process.env): string {
  return env.VIDEO_STORYBOARD_MODEL || env.AGENT_MODEL || DEFAULT_STORYBOARD_MODEL;
}

export function buildStoryboardDraftPrompt(input: VideoStoryboardDraftInput): string {
  const capabilities = getVideoModelCapabilities(input.defaultModel);
  const modelNote =
    capabilities.frameImages.includes("first_frame") &&
    capabilities.frameImages.includes("last_frame") &&
    capabilities.inputReferences
      ? "This model accepts first keyframes, last keyframes, and reference prompts."
      : "Respect the selected model capabilities and keep unsupported keyframes optional.";
  const secondsPerShot = Math.max(MIN_SHOT_SECONDS, Math.floor(input.durationSeconds / Math.max(1, input.shotCount)));

  return [
    "You are an expert short-form AI video storyboard director.",
    "Create production-ready Video Studio shot prompts for a node graph.",
    "",
    `title: ${input.title}`,
    `objective: ${input.objective}`,
    `platform: ${input.platform}`,
    `total duration: ${input.durationSeconds}s`,
    `shot count: ${input.shotCount}`,
    `target seconds per shot: about ${secondsPerShot}s`,
    `default video model: ${input.defaultModel || "project default"}`,
    `keyframe/reference mode: ${input.frameMode}`,
    `brand/product notes: ${input.brandNotes || "none"}`,
    "",
    modelNote,
    "Make the first shot hook readable in the first 1-2 seconds.",
    "Keep subjects, camera direction, environment, and visual continuity consistent across shots.",
    "Write prompts for actual video generation, not generic planning notes.",
    "Avoid text overlays, logos, watermarks, or instructions to the user.",
    `Every seconds value must be ${MIN_SHOT_SECONDS}-${MAX_SHOT_SECONDS} and all shots combined must stay within ${input.durationSeconds}s.`,
    "",
    "Return only JSON with this shape:",
    JSON.stringify(
      {
        shots: [
          {
            title: "short shot label",
            seconds: secondsPerShot,
            prompt: "motion prompt for the video_generation node",
            first_keyframe_prompt: "opening image keyframe prompt",
            last_keyframe_prompt: "ending image keyframe prompt",
            reference_prompt: "style/subject reference image prompt",
          },
        ],
      },
      null,
      2,
    ),
  ].join("\n");
}

export async function draftStoryboardWithOpenRouter(
  input: VideoStoryboardDraftInput,
  config: DraftConfig = {},
): Promise<VideoStoryboardDraftResult> {
  const apiKey = config.apiKey ?? serverProviderKey("openrouter");
  if (!apiKey) throw new Error("OPENROUTER_API_KEY is required for AI storyboard drafting");

  const model = config.model ?? storyboardDraftModelFromEnv();
  const fetchImpl = config.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const response = await fetchImpl(`${config.baseUrl ?? DEFAULT_OPENROUTER_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature: 0.35,
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: buildStoryboardDraftPrompt(input) }],
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const body = await response
        .text()
        .then((raw) => readableResponseBody(response, raw))
        .catch(() => "");
      throw new Error(`OpenRouter storyboard draft failed (${response.status}): ${body}`);
    }

    // A gateway page with a success status is named, not thrown as a JSON parse error.
    const body = parseBrokerResponseBody(response, await response.text());
    if (isBrokerResponseFailure(body)) throw new Error(`OpenRouter storyboard draft failed: ${body.message}`);
    const json = body as { choices?: Array<{ message?: { content?: string } }> } | null;
    const content = json?.choices?.[0]?.message?.content;
    if (!content) throw new Error("OpenRouter storyboard draft returned no content");
    const parsed = parseStoryboardDraftResponse(content, { fallbackModel: input.defaultModel || model });
    return normalizeStoryboardDraftResult(
      {
        ...parsed,
        model,
        note: "AI draft only. No video generation started; review, preview, then apply the graph.",
      },
      input,
    );
  } finally {
    clearTimeout(timeout);
  }
}

export function normalizeStoryboardDraftResult(
  result: VideoStoryboardDraftResult,
  input: VideoStoryboardDraftInput,
): VideoStoryboardDraftResult {
  const maxShots = Math.max(
    1,
    Math.min(result.shots.length, input.shotCount, Math.max(1, Math.floor(input.durationSeconds / MIN_SHOT_SECONDS))),
  );
  const draftShots = result.shots.slice(0, maxShots);
  const existingSeconds = draftShots.map((shot) => shot.seconds);
  const validExistingSeconds = existingSeconds.filter(isValidDraftSecond);
  const keepExistingSeconds =
    validExistingSeconds.length === existingSeconds.length &&
    validExistingSeconds.reduce((sum, seconds) => sum + seconds, 0) <= input.durationSeconds;
  const seconds = keepExistingSeconds ? validExistingSeconds : distributeShotSeconds(input.durationSeconds, maxShots);
  return {
    ...result,
    shots: draftShots.map((shot, index) => ({
      ...shot,
      model: shot.model ?? input.defaultModel,
      seconds: seconds[index] ?? MIN_SHOT_SECONDS,
    })),
  };
}

function isValidDraftSecond(seconds: number | undefined): seconds is number {
  if (seconds === undefined) return false;
  return Number.isInteger(seconds) && seconds >= MIN_SHOT_SECONDS && seconds <= MAX_SHOT_SECONDS;
}

export function distributeShotSeconds(totalSeconds: number, shotCount: number): number[] {
  // A duration only holds floor(total / MIN_SHOT_SECONDS) shots. Asking for more
  // used to be honoured by emitting sub-floor clips; drop the extra shots instead.
  const requested = Math.max(1, Math.floor(shotCount));
  const affordable = Math.max(1, Math.floor(Math.max(0, totalSeconds) / MIN_SHOT_SECONDS));
  const count = Math.min(requested, affordable);
  const safeTotal = Math.max(count * MIN_SHOT_SECONDS, Math.floor(totalSeconds));
  const cappedTotal = Math.min(safeTotal, count * MAX_SHOT_SECONDS);
  const base = Math.max(MIN_SHOT_SECONDS, Math.floor(cappedTotal / count));
  const remainder = cappedTotal - base * count;
  return Array.from({ length: count }, (_, index) => Math.min(MAX_SHOT_SECONDS, base + (index < remainder ? 1 : 0)));
}

export function parseStoryboardDraftResponse(raw: string, options: DraftParseOptions = {}): VideoStoryboardDraftResult {
  const parsed = parseJsonObject(extractJson(raw));
  const shotsRaw = (parsed as { shots?: unknown }).shots;
  if (!Array.isArray(shotsRaw) || shotsRaw.length === 0) throw new Error("AI storyboard response must include shots");
  if (shotsRaw.length > 12) throw new Error("AI storyboard response includes too many shots");

  return {
    model: options.fallbackModel ?? DEFAULT_STORYBOARD_MODEL,
    note: "AI draft only. No video generation started; review, preview, then apply the graph.",
    shots: shotsRaw.map((shot, index) => normalizeShot(shot, index, options.fallbackModel)),
  };
}

function extractJson(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced?.[1]) return fenced[1].trim();
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  return trimmed;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("AI storyboard response must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function normalizeShot(raw: unknown, index: number, fallbackModel: string | undefined): VideoStoryboardDraftShot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`shots[${index}] must be an object`);
  }
  const shot = raw as Record<string, unknown>;
  const prompt = stringField(shot.prompt, `shots[${index}].prompt`);
  const seconds = optionalShotSeconds(shot.seconds, `shots[${index}].seconds`);
  return {
    title: optionalString(shot.title) ?? `Shot ${index + 1}`,
    prompt,
    firstKeyframePrompt: optionalString(shot.first_keyframe_prompt ?? shot.firstKeyframePrompt),
    lastKeyframePrompt: optionalString(shot.last_keyframe_prompt ?? shot.lastKeyframePrompt),
    referencePrompt: optionalString(shot.reference_prompt ?? shot.referencePrompt),
    model: optionalString(shot.model) ?? fallbackModel,
    ...(seconds == null ? {} : { seconds }),
  };
}

function stringField(raw: unknown, field: string): string {
  const value = optionalString(raw);
  if (!value) throw new Error(`${field} is required`);
  return value;
}

function optionalString(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function optionalShotSeconds(raw: unknown, field: string): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const [minSeconds, maxSeconds] = VIDEO_DURATION_BOUNDS_SECONDS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < minSeconds || raw > maxSeconds) {
    throw new Error(`${field} must be an integer between ${minSeconds} and ${maxSeconds}`);
  }
  return raw;
}
