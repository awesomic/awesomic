import { ArrowDown, Check, Circle, CircleCheck, ExternalLink, Link as LinkIcon } from "lucide-react";
import { CopyIcon } from "@/components/icons";
import { MEMORY_EXPORT_PROMPT } from "@/components/settings/MemoryImportPage";
import { Badge } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { instanceUiDefaults } from "@/lib/instance-ui-defaults";
import { MEDIA_CLASS, PANEL_CLASS, STAGE_CLASS } from "./new-task-onboarding-media";

export const MACHINE_STEPS = ["Installed dependencies", "Started dev server", "App is live"] as const;

export function MachineHeader() {
  return (
    <div className="flex items-center gap-2 border-b border-border px-4 py-3">
      <span className="size-2 rounded-full bg-emerald-500 shadow-[0_0_0_3px_rgb(16_185_129/0.18)]" />
      <span className="text-sm font-medium text-foreground">Cloud computer</span>
      <Badge variant="success" className="ml-auto">
        Running
      </Badge>
    </div>
  );
}

export function MachineFooter() {
  return (
    <div className="flex items-center gap-2 border-t border-border bg-muted/40 px-4 py-3">
      <Badge variant="outline" className="min-w-0 font-mono">
        <LinkIcon data-icon="inline-start" />
        <span className="truncate">your-app.{instanceUiDefaults.sitesBaseDomain ?? "example.com"}</span>
      </Badge>
      <Badge className="ml-auto shrink-0">
        Open app
        <ExternalLink data-icon="inline-end" />
      </Badge>
    </div>
  );
}

export function MachineStepIcon() {
  return <CircleCheck className="size-4 text-emerald-600 dark:text-emerald-400" />;
}

const LINE_START_MS = 300;
const LINE_DRAW_MS = 1800;
const STEP_DONE_AT = [LINE_START_MS, LINE_START_MS + LINE_DRAW_MS * 0.35, LINE_START_MS + LINE_DRAW_MS] as const;

function TimelineCheck({ delay }: { delay: number }) {
  return (
    <span className="relative z-10 flex size-4 shrink-0 items-center justify-center rounded-full bg-background">
      <Circle className="size-4 text-muted-foreground/50" />
      <CircleCheck
        className="onb-fade absolute inset-0 size-4 text-emerald-600 dark:text-emerald-400"
        style={{ animationDelay: `${delay}ms`, animationDuration: "200ms" }}
      />
    </span>
  );
}

export function MachineVisual() {
  return (
    <div aria-hidden className={cn(MEDIA_CLASS, STAGE_CLASS, "justify-center")}>
      <div className={cn(PANEL_CLASS, "overflow-hidden")}>
        <MachineHeader />
        <div className="px-5 py-5">
          <div className="relative flex flex-col gap-8">
            <span className="absolute top-2 bottom-2 left-2 w-0.5 -translate-x-1/2">
              <span
                className="onb-draw-down block h-full w-0 border-l-2 border-dashed border-foreground/25"
                style={{ animationDelay: `${LINE_START_MS}ms` }}
              />
            </span>
            {MACHINE_STEPS.map((step, index) => (
              <div key={step} className="flex items-center gap-3">
                <TimelineCheck delay={STEP_DONE_AT[index] ?? 0} />
                <span className="text-sm leading-4 font-medium text-foreground">{step}</span>
              </div>
            ))}
          </div>
        </div>
        <div className="onb-fade" style={{ animationDelay: `${LINE_START_MS + LINE_DRAW_MS + 200}ms` }}>
          <MachineFooter />
        </div>
      </div>
    </div>
  );
}

function StepHeader({ value, title }: { value: number; title: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="flex size-6 items-center justify-center rounded-md bg-muted text-xs font-semibold text-foreground">
        {value}
      </span>
      <span className="text-sm font-medium text-foreground">{title}</span>
    </div>
  );
}

const PASTED_LINES = [
  "Tone: friendly, short answers, no jargon",
  "Brand: navy and coral, rounded type",
  "Audience: small business owners in the US",
] as const;

// The phone stories render the two action buttons 20% larger (height, padding, type and icons).
const STORIES_ACTION_CLASS = "h-6! px-2.5! text-xs! [&_svg]:size-3!";

export function MemoryVisual({ stories = false }: { stories?: boolean }) {
  return (
    <div aria-hidden className={cn(MEDIA_CLASS, STAGE_CLASS, "gap-1.5")}>
      <div className={cn(PANEL_CLASS, "onb-rise flex flex-1 flex-col gap-2.5 p-3.5")}>
        <StepHeader value={1} title="Copy prompt" />
        <div className="rounded-md bg-muted/60 px-2.5 py-2 text-xs/relaxed text-muted-foreground">
          <p className="line-clamp-2">{MEMORY_EXPORT_PROMPT}</p>
        </div>
        <span className="onb-press mt-auto self-start rounded-full" style={{ animationDelay: "550ms" }}>
          <Badge
            variant="outline"
            className={cn("relative w-27 justify-center", stories && cn(STORIES_ACTION_CLASS, "w-32"))}
          >
            <span className="onb-unflash inline-flex items-center gap-1" style={{ animationDelay: "650ms" }}>
              <CopyIcon className="size-2.5" />
              Copy prompt
            </span>
            <span
              className="onb-flash absolute inset-0 inline-flex items-center justify-center gap-1"
              style={{ animationDelay: "650ms" }}
            >
              <Check className="size-2.5" />
              Copied
            </span>
          </Badge>
        </span>
      </div>
      <ArrowDown
        className="onb-grow-y mx-auto size-4 shrink-0 text-muted-foreground"
        style={{ animationDelay: "1300ms" }}
      />
      <div
        className={cn(PANEL_CLASS, "onb-rise flex flex-1 flex-col gap-2.5 p-3.5")}
        style={{ animationDelay: "1500ms" }}
      >
        <StepHeader value={2} title="Paste the answer" />
        <div className="relative flex-1 rounded-md border border-dashed border-border px-2.5 py-2 text-xs/relaxed">
          <span
            className="onb-fade-out absolute inset-x-2.5 top-2 text-muted-foreground/70"
            style={{ animationDelay: "1900ms" }}
          >
            Paste memory details here
          </span>
          {PASTED_LINES.map((line, index) => (
            <p
              key={line}
              className="onb-reveal-x truncate text-foreground"
              style={{ animationDelay: `${2000 + index * 350}ms` }}
            >
              {line}
            </p>
          ))}
        </div>
        <span className="onb-press self-end rounded-full" style={{ animationDelay: "3300ms" }}>
          <Badge className={cn(stories && STORIES_ACTION_CLASS)}>Add to Memory</Badge>
        </span>
      </div>
    </div>
  );
}
