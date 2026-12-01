import { cva } from "class-variance-authority";
import { ChevronDown, MousePointer2, Sparkles, UserRound } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CodexIcon, FolderIcon } from "@/components/icons";
import type { TaskResponsibility } from "@/components/project/responsibility-segmented-control";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { TALENT_MODE_AVAILABLE } from "@/lib/hosted-surfaces";
import { MEDIA_CLASS } from "./new-task-onboarding-media";
import { usePrefersReducedMotion } from "./use-prefers-reduced-motion";

const PILL_CLASS =
  "cn-select-trigger flex h-6! w-fit shrink-0 items-center whitespace-nowrap font-normal text-foreground [&_svg]:shrink-0";

type CursorStep = "hidden" | "to-human" | "human-press" | "to-agent" | "agent-press" | "gone";

const SCRIPT: readonly { at: number; step: CursorStep }[] = [
  { at: 700, step: "to-human" },
  { at: 1300, step: "human-press" },
  { at: 2300, step: "to-agent" },
  { at: 2900, step: "agent-press" },
  { at: 3250, step: "gone" },
];

const HUMAN_STEPS: readonly CursorStep[] = ["human-press", "to-agent"];

/**
 * The prompt card. Drawn wider than the stage and zoomed, so it runs off the
 * right edge like a crop of the real composer. On a touch tablet that read as
 * a card cut off by mistake, so there it sits whole inside the stage instead.
 */
const promptCard = cva(
  "onb-slide-in-right absolute top-1/2 left-5 -translate-y-1/2 rounded-xl border border-border bg-background p-2.5 shadow-[0_1px_2px_rgb(0_0_0/0.05),0_12px_32px_-16px_rgb(0_0_0/0.2)]",
  {
    variants: {
      surface: {
        dialog: "w-168 origin-left scale-110 pointer-coarse:right-5 pointer-coarse:w-auto pointer-coarse:scale-100",
        stories: "w-168 origin-left scale-110",
      },
    },
  },
);

// The pills under the prompt wrap rather than spill out of the whole card on a narrow touch dialog.
const pillRow = cva("flex items-center gap-1.5", {
  variants: { surface: { dialog: "pointer-coarse:flex-wrap", stories: "" } },
});

const RESPONSIBILITY_TRANSITION_CLASS =
  "animate-in fade-in-0 slide-in-from-left-1 duration-[var(--dur-composer-grow)] ease-[var(--ease-composer-grow)] motion-reduce:animate-none";

const SWITCHER_OPTIONS: readonly { value: TaskResponsibility; label: string; Icon: typeof UserRound }[] = [
  { value: "agent", label: "Agent", Icon: Sparkles },
  { value: "human", label: "Talent", Icon: UserRound },
];

function SwitcherReplica({ value }: { value: TaskResponsibility }) {
  return (
    <ToggleGroup type="single" value={value} variant="outline" size="sm" spacing={0} tabIndex={-1}>
      {SWITCHER_OPTIONS.map(({ value: option, label, Icon }, index) => (
        <ToggleGroupItem
          key={option}
          value={option}
          aria-label={label}
          tabIndex={-1}
          className={cn(
            "text-muted-foreground aria-checked:bg-muted! aria-checked:text-foreground",
            index > 0 && "border-l-0!",
          )}
        >
          <Icon />
          <span>{label}</span>
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

// On a phone the Agent/Talent toggle grows to its 36px touch height, so the pills match it there.
function Pill({ children, stories }: { children: ReactNode; stories: boolean }) {
  return (
    <span data-slot="select-trigger" data-size="sm" className={cn(PILL_CLASS, stories && "h-9!")}>
      {children}
      <ChevronDown className="cn-select-trigger-icon" />
    </span>
  );
}

function Cursor({ x, y, pressed, visible }: { x: number; y: number; pressed: boolean; visible: boolean }) {
  return (
    <MousePointer2
      aria-hidden
      strokeWidth={1.5}
      className="pointer-events-none fill-foreground stroke-background absolute top-0 left-0 z-10 size-5 drop-shadow-[0_2px_3px_rgb(0_0_0/0.35)] transition-[transform,opacity] duration-500 ease-[cubic-bezier(0.22,1,0.36,1)]"
      style={{
        transform: `translate(${x}px, ${y}px) scale(${pressed ? 0.85 : 1})`,
        opacity: visible ? 1 : 0,
      }}
    />
  );
}

export function ComposerVisual({ stories = false }: { stories?: boolean }) {
  const reducedMotion = usePrefersReducedMotion();
  // Without the Talent switch there is nothing for the cursor to show: the card stays on Agent.
  const animated = TALENT_MODE_AVAILABLE && !reducedMotion;
  const [step, setStep] = useState<CursorStep>(animated ? "hidden" : "gone");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [targets, setTargets] = useState({ agent: { x: 0, y: 0 }, human: { x: 0, y: 0 }, start: { x: 0, y: 0 } });

  useEffect(() => {
    if (!animated) return;
    const timers = SCRIPT.map(({ at, step: next }) => window.setTimeout(() => setStep(next), at));
    return () => timers.forEach(window.clearTimeout);
  }, [animated]);

  useLayoutEffect(() => {
    const measure = () => {
      const stage = stageRef.current;
      if (!stage) return;
      const box = stage.getBoundingClientRect();
      // The cursor moves in the stage's own pixels; a scaled stage (the phone
      // stories, the tablet dialog) measures in screen pixels, so divide the scale out.
      const scale = stage.offsetWidth > 0 && box.width > 0 ? box.width / stage.offsetWidth : 1;
      const center = (label: string) => {
        const item = stage.querySelector<HTMLElement>(`[aria-label="${label}"]`)?.getBoundingClientRect();
        return item
          ? {
              x: (item.left - box.left + item.width * 0.45) / scale,
              y: (item.top - box.top + item.height * 0.4) / scale,
            }
          : { x: 0, y: 0 };
      };
      setTargets({
        agent: center("Agent"),
        human: center("Talent"),
        start: { x: (box.width / scale) * 0.8, y: (box.height / scale) * 0.85 },
      });
    };
    measure();
    const timer = window.setTimeout(measure, 640);
    return () => window.clearTimeout(timer);
  }, []);

  const responsibility: TaskResponsibility = HUMAN_STEPS.includes(step) ? "human" : "agent";
  const at =
    step === "hidden" ? targets.start : step === "to-human" || step === "human-press" ? targets.human : targets.agent;
  const pressed = step === "agent-press" || step === "human-press";
  const surface = stories ? "stories" : "dialog";

  return (
    <div aria-hidden className={cn(MEDIA_CLASS, "pointer-events-none select-none")}>
      <div ref={stageRef} className="absolute inset-0">
        <div inert className={promptCard({ surface })}>
          <p className="px-1 pt-1 pb-8 text-base text-muted-foreground">
            Pitch deck for a seed-stage AI productivity startup
          </p>
          <div className={pillRow({ surface })}>
            {TALENT_MODE_AVAILABLE ? <SwitcherReplica value={responsibility} /> : null}
            <Pill stories={stories}>
              <FolderIcon className="size-3.5 text-foreground" />
              <span>Acme</span>
            </Pill>
            {responsibility === "human" ? (
              <Pill stories={stories}>
                <UserRound className="size-3.5 text-foreground" />
                <span>Auto-match</span>
              </Pill>
            ) : (
              <div className={RESPONSIBILITY_TRANSITION_CLASS}>
                <Pill stories={stories}>
                  <CodexIcon className="size-4.5 rounded-xs" />
                  <span>GPT-6.1 Terra</span>
                </Pill>
              </div>
            )}
          </div>
        </div>
        <Cursor x={at.x} y={at.y} pressed={pressed} visible={step !== "hidden" && step !== "gone"} />
      </div>
    </div>
  );
}
