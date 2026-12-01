import type { ReactNode } from "react";
import { PeacefulHillsDoodle } from "./peaceful-hills-doodle";
import type { DoodleProps } from "./types";

type DoodleComponent = (props: DoodleProps) => ReactNode;

const DOODLE_REGISTRY = {
  "peaceful-hills": PeacefulHillsDoodle,
} satisfies Record<string, DoodleComponent>;

export type DoodleId = keyof typeof DOODLE_REGISTRY;

export const DOODLE_IDS = Object.keys(DOODLE_REGISTRY) as DoodleId[];

export interface DoodleSceneProps extends DoodleProps {
  id: DoodleId;
}

export function DoodleScene({ id, className }: DoodleSceneProps) {
  const Doodle = DOODLE_REGISTRY[id];
  if (className === undefined) {
    return <Doodle />;
  }
  return <Doodle className={className} />;
}
