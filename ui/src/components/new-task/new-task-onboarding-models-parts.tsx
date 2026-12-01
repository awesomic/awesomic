import { Check } from "lucide-react";
import cursorLogo from "@/assets/provider-logos/cursor.svg";
import {
  AiSparkleIcon,
  AlibabaIcon,
  ByteDanceIcon,
  ClaudeCodeIcon,
  CodexIcon,
  GoogleDeepMindIcon,
  KlingIcon,
  OpenCodeIcon,
  SpaceXAIIcon,
  ZAIIcon,
} from "@/components/icons";
import { Badge, buttonVariants, Card } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { isAgentProviderOffered } from "@/lib/agent-models";
import type { ExampleCard } from "./new-task-onboarding-media";

const ALL_MODEL_OPTIONS = [
  { name: "Claude", offered: true, icon: <ClaudeCodeIcon className="size-3.5 shrink-0 rounded-xs" /> },
  { name: "Codex", offered: true, icon: <CodexIcon className="size-4.5 shrink-0 rounded-xs" /> },
  {
    name: "Cursor",
    offered: isAgentProviderOffered("cursor"),
    icon: <img src={cursorLogo} alt="" className="size-3.5 shrink-0 object-contain dark:invert" />,
  },
  {
    name: "OpenCode",
    offered: isAgentProviderOffered("opencode"),
    icon: <OpenCodeIcon className="size-3.5 shrink-0 rounded-xs" />,
  },
  { name: "Seedance", offered: true, icon: <ByteDanceIcon className="size-3.5 shrink-0" /> },
] as const;

/** The agents the welcome names: each only where this edition offers its models (`isAgentProviderOffered`). */
export const MODEL_OPTIONS = ALL_MODEL_OPTIONS.filter((model) => model.offered);

// Gemini also names the image models; Grok runs only through Cursor, GLM through OpenCode or Cursor.
const MORE_LEFT = [
  { name: "Gemini", offered: true, icon: <GoogleDeepMindIcon className="size-3.5 shrink-0" /> },
  {
    name: "Grok",
    offered: isAgentProviderOffered("cursor"),
    icon: <SpaceXAIIcon className="size-3.5 shrink-0 rounded-xs" />,
  },
  {
    name: "GLM",
    offered: isAgentProviderOffered("opencode") || isAgentProviderOffered("cursor"),
    icon: <ZAIIcon className="size-3.5 shrink-0 rounded-xs" />,
  },
].filter((model) => model.offered);

const MORE_RIGHT = [
  { name: "Veo", icon: <GoogleDeepMindIcon className="size-3.5 shrink-0" /> },
  { name: "Kling", icon: <KlingIcon className="size-3.5 shrink-0" /> },
  { name: "Wan", icon: <AlibabaIcon className="size-3.5 shrink-0" /> },
] as const;

export const EDGE_FADE_CLASS =
  "[mask-image:linear-gradient(to_right,transparent,black_16%,black_84%,transparent)] [-webkit-mask-image:linear-gradient(to_right,transparent,black_16%,black_84%,transparent)]";

const TAG_CLASS =
  "h-6! shrink-0 gap-1! bg-background! px-1.75! text-xs! font-medium shadow-[0_1px_2px_rgb(0_0_0/0.06)]";

export function ModelTagStrip() {
  return (
    <div className={cn("flex w-full justify-center gap-1 overflow-hidden whitespace-nowrap", EDGE_FADE_CLASS)}>
      {[...MORE_LEFT, ...MODEL_OPTIONS, ...MORE_RIGHT].map((model) => (
        <Badge key={model.name} variant="outline" className={TAG_CLASS}>
          {model.icon}
          {model.name}
        </Badge>
      ))}
    </div>
  );
}

export function ModelTags({ className }: { className?: string }) {
  return (
    <div className={cn("flex flex-wrap items-center justify-center gap-1", className)}>
      {MODEL_OPTIONS.map((model) => (
        <Badge key={model.name} variant="outline" className={TAG_CLASS}>
          {model.icon}
          {model.name}
        </Badge>
      ))}
    </div>
  );
}

export function ModelMenu({ selected = "Claude" }: { selected?: string }) {
  return (
    <div className="w-full rounded-lg bg-popover p-1 text-popover-foreground shadow-[0_12px_32px_-8px_rgb(0_0_0/0.35)] ring-1 ring-foreground/10">
      {MODEL_OPTIONS.map((model) => (
        <div
          key={model.name}
          className={cn(
            "flex min-h-7 w-full items-center gap-2 rounded-md px-2 py-1 text-xs/relaxed",
            model.name === selected && "bg-accent",
          )}
        >
          {model.icon}
          <span className="min-w-0 flex-1 truncate text-foreground">{model.name}</span>
          {model.name === selected ? <Check className="size-3.5 shrink-0 text-foreground" /> : null}
        </div>
      ))}
    </div>
  );
}

interface ProjectCardProps {
  card: ExampleCard;
  className?: string;
  stories?: boolean;
}

export function ProjectCard({ card, className, stories = false }: ProjectCardProps) {
  return (
    <Card
      size="sm"
      padding="none"
      className={cn(
        "overflow-hidden rounded-2xl! shadow-[0_1px_2px_rgb(20_27_22/0.06),0_8px_24px_rgb(20_27_22/0.10)]",
        className,
      )}
    >
      <div className="mx-2 mt-2 aspect-video overflow-hidden rounded-md border border-foreground/10 bg-muted">
        <img src={card.src} alt="" width={960} height={540} className="size-full object-cover" />
      </div>
      <div className="flex flex-col items-start gap-1.5 px-3 pt-2.5 pb-2.5">
        <p className="line-clamp-1 text-xs font-medium text-foreground">{card.title}</p>
        <Badge variant="neutral" size="sm">
          {card.category}
        </Badge>
        <span className={cn(buttonVariants({ size: "sm" }), "pointer-events-none mt-1 w-full")}>
          {/* "Use template" reads as a label, not a call to action: 10.2px type and a 12px icon in the
              dialog's 12px button; ~10.4px type and ~12px icon in the phone sheet's 14px button. */}
          <span className={cn("inline-flex items-center", stories ? "gap-2 scale-74" : "gap-1.25 scale-85")}>
            <AiSparkleIcon className={stories ? "size-4" : "size-3.5"} />
            Use template
          </span>
        </span>
      </div>
    </Card>
  );
}
