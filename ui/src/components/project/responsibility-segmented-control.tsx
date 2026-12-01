import { cva, type VariantProps } from "class-variance-authority";
import { Sparkles, UserRound } from "lucide-react";
import { SparklesIcon, UserIcon } from "@/components/maia/hugeicons";
import { cn } from "@/components/ui/cn";
import { ScopedIcon } from "@/components/ui/scoped-icon";
import { useDesignStyle } from "@/components/ui/style-scope";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export type TaskResponsibility = "agent" | "human";

// iOS segmented control: two equal-width segments on a soft grey track (10px corners), and a
// white thumb (8px, concentric with the 2px inset) with the system's layered shadow that slides
// under the selected one. Both labels keep full ink; the selected one turns semibold. `!` clears the toggle's own muted "on" fill
// and the toggle-group's square edge radii, so only the thumb marks the selection.
// `h-6!` beats the toggle size's own height so each segment sits exactly inside the 2px inset.
// `size`: `default` is the composer toolbar's 28px track; `lg` is the 40px track that lines up with
// the phone's 40px search field on My Tasks. `adaptive` is `default` under a cursor and `lg` under a
// finger on a tablet, for a page header that a desktop and an iPad share.
// `style`: Mira keeps the iOS track above; Maia (preset bbVKEbb) draws the same control as its
// pill tabs list: a pill track, a pill thumb and pill segments; on desktop the track takes the Send
// button's 36px height. Its track is a step darker than Maia's muted so it still reads on the
// composer's own muted field.
export const segmentedTrackVariants = cva("relative grid shrink-0 grid-cols-2 items-center bg-foreground/8 p-0.5", {
  variants: {
    size: { default: "", lg: "", adaptive: "" },
    style: { mira: "", maia: "rounded-4xl! bg-foreground/10" },
  },
  compoundVariants: [
    { style: "mira", size: "default", className: "h-7 rounded-[calc(var(--radius-md)+2px)]!" },
    { style: "mira", size: "lg", className: "h-10 rounded-[calc(var(--radius-lg)+2px)]!" },
    {
      style: "mira",
      size: "adaptive",
      className:
        "h-7 rounded-[calc(var(--radius-md)+2px)]! not-phone:pointer-coarse:h-10 not-phone:pointer-coarse:rounded-[calc(var(--radius-lg)+2px)]!",
    },
    { style: "maia", size: "default", className: "h-7 not-phone:h-9" },
    { style: "maia", size: "lg", className: "h-10" },
    { style: "maia", size: "adaptive", className: "h-7 not-phone:h-9 not-phone:pointer-coarse:h-10" },
  ],
  defaultVariants: { size: "default", style: "mira" },
});

export const segmentedThumbVariants = cva(
  "pointer-events-none absolute inset-y-0.5 left-0.5 w-[calc(50%-2px)] bg-background shadow-[0_3px_8px_rgb(0_0_0/0.12),0_3px_1px_rgb(0_0_0/0.04)] ring-1 ring-black/2 transition-transform duration-300 [transition-timing-function:cubic-bezier(0.2,0,0,1)]",
  {
    variants: {
      size: { default: "", lg: "", adaptive: "" },
      style: { mira: "", maia: "rounded-4xl shadow-sm ring-foreground/10" },
    },
    compoundVariants: [
      { style: "mira", size: "default", className: "rounded-md" },
      { style: "mira", size: "lg", className: "rounded-lg" },
      { style: "mira", size: "adaptive", className: "rounded-md not-phone:pointer-coarse:rounded-lg" },
    ],
    defaultVariants: { size: "default", style: "mira" },
  },
);

export const segmentedItemVariants = cva(
  "relative z-10 min-h-0! justify-center bg-transparent! font-medium leading-none text-foreground/80 transition-[color,font-weight] duration-200 hover:text-foreground data-[state=on]:font-semibold data-[state=on]:text-foreground!",
  {
    variants: {
      size: {
        default: "px-2.5 text-sm",
        lg: "gap-1.5 px-2! text-sm",
        adaptive: "px-2.5 text-sm not-phone:pointer-coarse:gap-1.5 not-phone:pointer-coarse:px-3.5!",
      },
      style: { mira: "", maia: "rounded-4xl!" },
    },
    compoundVariants: [
      { style: "mira", size: "default", className: "h-6! rounded-md!" },
      { style: "mira", size: "lg", className: "h-9! rounded-lg!" },
      {
        style: "mira",
        size: "adaptive",
        className: "h-6! rounded-md! not-phone:pointer-coarse:h-9! not-phone:pointer-coarse:rounded-lg!",
      },
      { style: "maia", size: "default", className: "h-6! px-2! not-phone:h-8!" },
      { style: "maia", size: "lg", className: "h-9!" },
      { style: "maia", size: "adaptive", className: "h-6! px-2! not-phone:h-8! not-phone:pointer-coarse:h-9!" },
    ],
    defaultVariants: { size: "default", style: "mira" },
  },
);

const iconVariants = cva("", {
  variants: { size: { default: "size-3.5", lg: "size-4", adaptive: "size-3.5 not-phone:pointer-coarse:size-4" } },
  defaultVariants: { size: "default" },
});

type SegmentedControlSize = VariantProps<typeof segmentedTrackVariants>["size"];
type ResponsibilityOrder = "agent-first" | "human-first";

export function ResponsibilitySegmentedControl({
  value,
  onChange,
  disabled = false,
  size,
  order = "agent-first",
  ariaLabel = "Choose who is responsible",
  className,
}: {
  value: TaskResponsibility;
  onChange: (value: TaskResponsibility) => void;
  disabled?: boolean;
  size?: SegmentedControlSize;
  /** The board puts Human first; composer controls retain their Agent-first order. */
  order?: ResponsibilityOrder;
  ariaLabel?: string;
  className?: string;
}) {
  const selectedIndex = order === "human-first" ? (value === "human" ? 0 : 1) : value === "human" ? 1 : 0;
  const style = useDesignStyle();

  return (
    <ToggleGroup
      type="single"
      value={value}
      onValueChange={(next) => {
        if (next === "agent" || next === "human") onChange(next);
      }}
      disabled={disabled}
      aria-label={ariaLabel}
      data-responsibility-track=""
      className={cn(segmentedTrackVariants({ size, style }), className)}
    >
      <span
        aria-hidden="true"
        className={segmentedThumbVariants({ size, style })}
        style={{ transform: `translateX(${selectedIndex * 100}%)` }}
      />
      {order === "human-first" ? (
        <>
          <ToggleGroupItem value="human" aria-label="Human" className={segmentedItemVariants({ size, style })}>
            <ScopedIcon lucide={UserRound} hugeicons={UserIcon} className={iconVariants({ size })} />
            <span className="@max-md/prompt-toolbar:hidden">Human</span>
          </ToggleGroupItem>
          <ToggleGroupItem value="agent" aria-label="Agent" className={segmentedItemVariants({ size, style })}>
            <ScopedIcon lucide={Sparkles} hugeicons={SparklesIcon} className={iconVariants({ size })} />
            <span className="@max-md/prompt-toolbar:hidden">Agent</span>
          </ToggleGroupItem>
        </>
      ) : (
        <>
          <ToggleGroupItem value="agent" aria-label="Agent" className={segmentedItemVariants({ size, style })}>
            <ScopedIcon lucide={Sparkles} hugeicons={SparklesIcon} className={iconVariants({ size })} />
            <span className="@max-md/prompt-toolbar:hidden">Agent</span>
          </ToggleGroupItem>
          <ToggleGroupItem value="human" aria-label="Human" className={segmentedItemVariants({ size, style })}>
            <ScopedIcon lucide={UserRound} hugeicons={UserIcon} className={iconVariants({ size })} />
            <span className="@max-md/prompt-toolbar:hidden">Human</span>
          </ToggleGroupItem>
        </>
      )}
    </ToggleGroup>
  );
}
