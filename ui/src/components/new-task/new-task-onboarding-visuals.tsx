import type { WelcomeSlideId } from "@/lib/onboarding/welcome-slides";
import { ComposerVisual } from "./new-task-onboarding-composer";
import "./new-task-onboarding-motion.css";
import { ModelsVisual } from "./new-task-onboarding-models";
import { AppsVisual } from "./new-task-onboarding-phone";
import { MachineVisual, MemoryVisual } from "./new-task-onboarding-visuals-platform";
import { TeamVisual } from "./new-task-onboarding-visuals-team";

interface WelcomeSlideVisualProps {
  id: WelcomeSlideId;
  // The phone stories give each visual a taller 3:4 card, so some scenes enlarge their content.
  stories?: boolean;
}

export function WelcomeSlideVisual({ id, stories = false }: WelcomeSlideVisualProps) {
  if (id === "team") return <TeamVisual stories={stories} />;
  if (id === "models") return <ModelsVisual stories={stories} />;
  if (id === "machine") return <MachineVisual />;
  if (id === "memory") return <MemoryVisual stories={stories} />;
  if (id === "apps") return <AppsVisual stories={stories} />;
  return <ComposerVisual stories={stories} />;
}
