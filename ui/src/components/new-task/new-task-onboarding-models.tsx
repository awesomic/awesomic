import { cn } from "@/components/ui/cn";
import { EXAMPLE_CARDS, MEDIA_CLASS } from "./new-task-onboarding-media";
import { EDGE_FADE_CLASS, ModelTagStrip, ProjectCard } from "./new-task-onboarding-models-parts";

const LOOP = [
  ...EXAMPLE_CARDS.map((card) => ({ card, key: `a-${card.src}` })),
  ...EXAMPLE_CARDS.map((card) => ({ card, key: `b-${card.src}` })),
];

function CardMarquee({ cardClass, stories }: { cardClass: string; stories: boolean }) {
  return (
    <div className={cn("w-full overflow-hidden py-3", EDGE_FADE_CLASS)}>
      <div className="onb-marquee flex w-max">
        {LOOP.map(({ card, key }) => (
          <div key={key} className={cn("shrink-0 pr-3", cardClass)}>
            <ProjectCard card={card} className="shadow-none!" stories={stories} />
          </div>
        ))}
      </div>
    </div>
  );
}

// In the phone stories the whole scene renders 1.5× larger; it is laid out at two thirds of the
// card width first, so after scaling the edge fades still meet the card edges.
export function ModelsVisual({ stories = false }: { stories?: boolean }) {
  return (
    <div
      aria-hidden
      className={cn(MEDIA_CLASS, "pointer-events-none flex flex-col justify-center gap-1 py-4 select-none")}
    >
      <div className={cn("flex flex-col gap-1", stories && "mx-auto w-2/3 scale-150")}>
        <ModelTagStrip />
        <CardMarquee cardClass="w-44" stories={stories} />
      </div>
    </div>
  );
}
