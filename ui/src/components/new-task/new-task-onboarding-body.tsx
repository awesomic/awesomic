import type { WelcomeOutcome } from "@/components/onboarding/use-new-task-welcome";
import { Button } from "@/components/ui";
import type { WelcomeSlide } from "@/lib/onboarding/welcome-slides";

export function WelcomeSlideBody({
  slide,
  onFinish,
}: {
  slide: WelcomeSlide;
  onFinish: (outcome: WelcomeOutcome) => void;
}) {
  return (
    <>
      {slide.body}
      {slide.link ? (
        <>
          {" "}
          <Button
            type="button"
            variant="link"
            onClick={() => onFinish("memory")}
            className="inline! h-auto! border-0! p-0! align-baseline! font-medium! text-foreground! underline! underline-offset-2! whitespace-normal! [font-size:inherit]! [line-height:inherit]! hover:decoration-2 active:scale-100!"
          >
            {slide.link}
          </Button>
        </>
      ) : null}
    </>
  );
}
