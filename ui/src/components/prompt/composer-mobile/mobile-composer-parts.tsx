import type { ReactNode } from "react";
import type { AgentModelId, AgentProvider } from "@/api/agent-session";
import {
  AlibabaIcon,
  ByteDanceIcon,
  ClaudeCodeIcon,
  CodexIcon,
  FluxIcon,
  GoogleDeepMindIcon,
  KlingIcon,
  MiniMaxIcon,
  OpenAIBrandIcon,
  OpenCodeIcon,
  SpaceXAIIcon,
  ZAIIcon,
} from "@/components/icons";
import { cn } from "@/components/ui/cn";
import { IMAGE_MODEL_OPTIONS, type ImageModelProvider } from "@/lib/image-models";
import { VIDEO_MODEL_OPTIONS, type VideoModelProvider } from "@/lib/video-models";

export function AgentBrandIcon({ model }: { model: { id: AgentModelId; provider: AgentProvider } }) {
  if (model.id === "cursor/gemini-3.8-flash-high" || model.id === "cursor/gemini-3.1-pro")
    return <GoogleDeepMindIcon className="size-4 shrink-0" />;
  if (model.id === "cursor/cursor-grok-4.6-high" || model.id === "cursor/grok-4.7-high")
    return <SpaceXAIIcon className="size-4 shrink-0 rounded-sm" />;
  if (model.id === "cursor/glm-5.2-max") return <ZAIIcon className="size-4 shrink-0 rounded-sm" />;
  if (model.provider === "codex" || model.provider === "cursor")
    return <CodexIcon className="size-5 shrink-0 rounded-sm" />;
  if (model.provider === "opencode") return <OpenCodeIcon className="size-4 shrink-0 rounded-sm" />;
  return <ClaudeCodeIcon className="size-4 shrink-0 rounded-sm" />;
}

export function MobileImageBrandIcon({ provider }: { provider: ImageModelProvider }) {
  if (provider === "openai") return <OpenAIBrandIcon className="size-4 shrink-0" />;
  if (provider === "black-forest-labs") return <FluxIcon className="size-4 shrink-0 text-foreground" />;
  if (provider === "bytedance-seed") return <ByteDanceIcon className="size-4 shrink-0" />;
  return <GoogleDeepMindIcon className="size-4 shrink-0" />;
}

export function MobileVideoBrandIcon({ provider }: { provider: VideoModelProvider }) {
  if (provider === "openai") return <OpenAIBrandIcon className="size-4 shrink-0" />;
  if (provider === "bytedance") return <ByteDanceIcon className="size-4 shrink-0" />;
  if (provider === "kuaishou") return <KlingIcon className="size-4 shrink-0" />;
  if (provider === "minimax") return <MiniMaxIcon className="size-4 shrink-0" />;
  if (provider === "alibaba") return <AlibabaIcon className="size-4 shrink-0" />;
  return <GoogleDeepMindIcon className="size-4 shrink-0" />;
}

export const MOBILE_IMAGE_PROVIDER_LABELS = IMAGE_MODEL_OPTIONS.reduce<string[]>((labels, option) => {
  if (!labels.includes(option.lab)) labels.push(option.lab);
  return labels;
}, []);

export const MOBILE_VIDEO_PROVIDER_LABELS = VIDEO_MODEL_OPTIONS.reduce<string[]>((labels, option) => {
  if (!labels.includes(option.lab)) labels.push(option.lab);
  return labels;
}, []);

export function MobileReasoningBars({ activeBars }: { activeBars: 1 | 2 | 3 | 4 }) {
  return (
    // Bars are fractions of the 16px box (4/6/10/14px, 2px wide), so a caller
    // that sizes the box up gets proportionally larger bars.
    <span className="flex size-4 shrink-0 items-end gap-0.5" aria-hidden="true">
      {([1, 2, 3, 4] as const).map((bar) => (
        <span
          key={bar}
          className={cn(
            "w-1/8 rounded-full bg-foreground",
            bar === 1 && "h-1/4",
            bar === 2 && "h-3/8",
            bar === 3 && "h-5/8",
            bar === 4 && "h-7/8",
            bar > activeBars && "opacity-0",
          )}
        />
      ))}
    </span>
  );
}

export function contextRingToneClass(tone: "neutral" | "warning" | "danger"): string {
  if (tone === "danger") return "text-destructive";
  if (tone === "warning") return "text-warning";
  return "text-muted-foreground";
}

export function MobileContextRing({ percent }: { percent: number }) {
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const fillRatio = Math.max(0, Math.min(100, percent)) / 100;
  const dash = circumference * fillRatio;
  return (
    <svg viewBox="0 0 16 16" className="size-4" aria-hidden="true">
      <circle cx="8" cy="8" r={radius} fill="none" stroke="var(--border)" strokeWidth="2.25" />
      <circle
        cx="8"
        cy="8"
        r={radius}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeDasharray={`${dash} ${circumference - dash}`}
        transform="rotate(-90 8 8)"
      />
    </svg>
  );
}

/**
 * The picked value's name beside a picker's icon, shown on a wide phone only
 * (see `WIDE_PHONE_LABELLED_SETTING_CLASS`). The outer span only toggles: the
 * same unlayered chat rule squares every direct `span` child of these buttons
 * (it sizes the effort bars), and `display: contents` has no box to size.
 */
export function WidePhoneSettingLabel({ children }: { children: ReactNode }) {
  return (
    <span className="hidden phone-wide:contents phone-landscape-wide:contents">
      <span className="whitespace-nowrap">{children}</span>
    </span>
  );
}
