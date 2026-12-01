import { StatusBatteryIcon, StatusCellularIcon, StatusWifiIcon } from "@/components/icons";
import { cn } from "@/components/ui/cn";
import { APP_ICON, MEDIA_CLASS, PHONE_SCREEN } from "./new-task-onboarding-media";

// External brand exception (AGENTS.md design tokens): this is a picture of an iPhone, so its
// hardware and iOS system chrome use Apple's light-appearance colours from the Apple Human
// Interface Guidelines (Color: system backgrounds and labels). It stays light in both app
// themes because the screenshot inside it is light, so Mira's theme tokens cannot apply.
// Every raw colour of the mock lives here and nowhere else.
const IOS_COLOR = {
  frame: "bg-neutral-950 ring-neutral-700/60",
  island: "bg-black",
  screen: "bg-white text-neutral-950",
  banner: "bg-white/80 ring-black/5",
  label: "text-neutral-900",
  secondaryLabel: "text-neutral-500",
} as const;

function NotificationBanner() {
  return (
    <div
      className={cn(
        "onb-drop absolute inset-x-[0.55em] top-[3.6em] z-10 flex items-center gap-[0.6em] rounded-[1.25em] px-[0.7em] py-[0.6em] shadow-[0_0.4em_1.4em_rgb(0_0_0/0.18)] ring-1 backdrop-blur-xl",
        IOS_COLOR.banner,
      )}
      style={{ animationDelay: "650ms" }}
    >
      <img src={APP_ICON} alt="" className="size-[2.3em] shrink-0 rounded-[0.55em]" />
      <div className="min-w-0 flex-1 leading-tight">
        <div className="flex items-baseline justify-between gap-2">
          <span className={cn("text-[1.05em] font-semibold", IOS_COLOR.label)}>Awesomic</span>
          <span className={cn("text-[0.85em]", IOS_COLOR.secondaryLabel)}>now</span>
        </div>
        <p className={cn("truncate text-[1em]", IOS_COLOR.label)}>Your task is finished.</p>
      </div>
    </div>
  );
}

function StatusBar() {
  return (
    <div className={cn("grid h-[3.3em] grid-cols-[1fr_7.8em_1fr] items-center", IOS_COLOR.screen)}>
      <span className="justify-self-center pl-[0.6em] text-[1.05em] font-semibold tracking-[-0.01em] [font-family:-apple-system,BlinkMacSystemFont,'SF_Pro_Text',system-ui,sans-serif]">
        9:41
      </span>
      <span />
      <span className="flex items-center gap-[0.35em] justify-self-center pr-[0.4em]">
        <StatusCellularIcon className="size-[1.05em]" />
        <StatusWifiIcon className="size-[0.95em]" />
        <StatusBatteryIcon className="size-[1.66em]" />
      </span>
    </div>
  );
}

function IPhone({ className }: { className?: string }) {
  return (
    <div
      className={cn(
        "relative rounded-[3.1em] p-[0.42em] shadow-[0_1.5em_3em_-1em_rgb(0_0_0/0.45)] ring-1",
        IOS_COLOR.frame,
        className,
      )}
    >
      <div className={cn("relative overflow-hidden rounded-[2.7em]", IOS_COLOR.screen)}>
        <div
          className={cn(
            "absolute top-[0.68em] left-1/2 z-20 h-[2.25em] w-[7.6em] -translate-x-1/2 rounded-full",
            IOS_COLOR.island,
          )}
        />
        <StatusBar />
        <img
          src={PHONE_SCREEN.src}
          alt=""
          width={PHONE_SCREEN.width}
          height={PHONE_SCREEN.height}
          className="block w-full"
        />
        <NotificationBanner />
      </div>
    </div>
  );
}

// In the dialog the phone (`w-53` = 212px wide, `.onb-phone-scale` = 8.75px type, 20px from the top) runs off
// the bottom of the 361px stage. The phone stories card is taller, so the phone scales with the visible height
// to keep that crop: 0.6217 = 212px / 341px and 0.02566 = 8.75px / 341px. Change them with the dialog phone.
const STORIES_PHONE_CLASS = "w-[calc((100cqh_-_1.25rem)_*_0.6217)] [font-size:calc((100cqh_-_1.25rem)_*_0.02566)]";

export function AppsVisual({ stories = false }: { stories?: boolean }) {
  return (
    <div aria-hidden className={cn(MEDIA_CLASS, "pointer-events-none select-none", stories && "[container-type:size]")}>
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_50%_30%,rgb(255_255_255/0.7),transparent_70%)] dark:bg-[radial-gradient(ellipse_at_50%_30%,rgb(255_255_255/0.08),transparent_70%)]" />
      <IPhone
        className={cn(
          "onb-rise absolute left-1/2 -translate-x-1/2 [animation-duration:420ms]",
          "top-5",
          stories ? STORIES_PHONE_CLASS : "onb-phone-scale w-53",
        )}
      />
    </div>
  );
}
