/**
 * Display lookup for the models and agents a trend names (`GalleryItem.models`).
 * The ids are the server's closed vocabulary (worker-engine
 * gallery-catalog/models.ts): the four agent harnesses, every chat model row,
 * and every image and video generation model. Labels, vendors and logos come
 * from the existing UI catalogs; there is no second registry here.
 */
import type { ReactElement } from "react";
import {
  ClaudeCodeIcon,
  CodexIcon,
  CursorIcon,
  GoogleDeepMindIcon,
  OpenAIBrandIcon,
  OpenCodeIcon,
  SpaceXAIIcon,
  ZAIIcon,
} from "@/components/icons";
import { IMAGE_MODEL_BRAND_ICONS } from "@/components/settings/ImageModelLogo";
import { VIDEO_MODEL_BRAND_ICONS } from "@/components/settings/VideoModelLogo";
import { AGENT_MODEL_OPTIONS } from "@/lib/agent-models";
import catalog from "@/lib/generated/model-catalog.json";
import { IMAGE_MODEL_OPTIONS } from "@/lib/image-models";
import { VIDEO_MODEL_OPTIONS } from "@/lib/video-models";

export type TrendModelKind = "agent" | "chat" | "image" | "video";
export type TrendModelLogo = (props: { className?: string }) => ReactElement;

export interface TrendModel {
  id: string;
  label: string;
  /** Absent for an id the UI does not know. */
  kind?: TrendModelKind;
  vendor?: string;
  Logo?: TrendModelLogo;
}

/** Agent harness ids. Must match worker-engine gallery-catalog/models.ts TREND_HARNESS_IDS. */
export const TREND_HARNESS_IDS = ["claude-code", "codex", "cursor", "opencode"] as const;

const HARNESSES: readonly TrendModel[] = [
  { id: "claude-code", label: "Claude Code", kind: "agent", vendor: "Anthropic", Logo: ClaudeCodeIcon },
  { id: "codex", label: "Codex", kind: "agent", vendor: "OpenAI", Logo: CodexIcon },
  { id: "cursor", label: "Cursor", kind: "agent", vendor: "Cursor", Logo: CursorIcon },
  { id: "opencode", label: "OpenCode", kind: "agent", vendor: "OpenCode", Logo: OpenCodeIcon },
];

/** Chat-model vendor by id family. Display only; never used to match or normalize ids. */
const CHAT_VENDORS: ReadonlyArray<{ pattern: RegExp; vendor: string; Logo?: TrendModelLogo }> = [
  { pattern: /^(cursor\/)?claude-/, vendor: "Anthropic", Logo: ClaudeCodeIcon },
  { pattern: /^(cursor\/)?gpt-/, vendor: "OpenAI", Logo: OpenAIBrandIcon },
  { pattern: /^(z-ai\/|cursor\/glm-)/, vendor: "Z.ai", Logo: ZAIIcon },
  { pattern: /^(moonshotai\/|cursor\/kimi-)/, vendor: "Moonshot AI" },
  { pattern: /^cursor\/gemini-/, vendor: "Google", Logo: GoogleDeepMindIcon },
  { pattern: /^cursor\/(cursor-)?grok-/, vendor: "xAI", Logo: SpaceXAIIcon },
  { pattern: /^cursor\/composer-/, vendor: "Cursor", Logo: CursorIcon },
];

const PICKER_LABELS: ReadonlyMap<string, string> = new Map(AGENT_MODEL_OPTIONS.map((model) => [model.id, model.label]));

function chatModel(id: string, displayName: string): TrendModel {
  const family = CHAT_VENDORS.find((entry) => entry.pattern.test(id));
  return {
    id,
    label: PICKER_LABELS.get(id) ?? displayName,
    kind: "chat",
    ...(family ? { vendor: family.vendor, ...(family.Logo ? { Logo: family.Logo } : {}) } : {}),
  };
}

const IMAGE_MODELS: readonly TrendModel[] = IMAGE_MODEL_OPTIONS.map((model) => ({
  id: model.id,
  label: model.label,
  kind: "image",
  vendor: model.lab,
  Logo: IMAGE_MODEL_BRAND_ICONS[model.brand],
}));

const VIDEO_MODELS: readonly TrendModel[] = VIDEO_MODEL_OPTIONS.map((model) => {
  const Logo = VIDEO_MODEL_BRAND_ICONS[model.brand];
  return { id: model.id, label: model.label, kind: "video", vendor: model.lab, ...(Logo ? { Logo } : {}) };
});

/** Every id the server accepts, including retired and Cursor runtime chat ids that pickers hide. */
const BY_ID: ReadonlyMap<string, TrendModel> = new Map(
  [
    ...HARNESSES,
    ...catalog.models.map((row) => chatModel(row.id, row.displayName)),
    ...IMAGE_MODELS,
    ...VIDEO_MODELS,
  ].map((model) => [model.id, model]),
);

/** Picker choices: agents, then selectable chat models, then image and video models. */
export const TREND_MODEL_OPTIONS: readonly TrendModel[] = [
  ...HARNESSES,
  ...AGENT_MODEL_OPTIONS.map((model) => BY_ID.get(model.id) ?? chatModel(model.id, model.label)),
  ...IMAGE_MODELS,
  ...VIDEO_MODELS,
];

/** Display data for a stored model id; an unknown id shows as itself. */
export function resolveTrendModel(id: string): TrendModel {
  return BY_ID.get(id) ?? { id, label: id };
}
