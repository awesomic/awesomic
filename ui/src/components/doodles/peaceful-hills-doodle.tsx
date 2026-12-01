import { cn } from "@/components/ui/cn";
import peacefulHillsImageUrl from "./assets/peaceful-hills.jpg";
import type { DoodleProps } from "./types";

export function PeacefulHillsDoodle({ className }: DoodleProps) {
  return (
    <div className={cn("doodle-peaceful-hills", className)} aria-hidden="true">
      <div className="doodle-peaceful-hills__window">
        <div className="doodle-peaceful-hills__sky" />
        <div className="doodle-peaceful-hills__cloud doodle-peaceful-hills__cloud--left" />
        <div className="doodle-peaceful-hills__cloud doodle-peaceful-hills__cloud--right" />
        <div className="doodle-peaceful-hills__cloud doodle-peaceful-hills__cloud--small" />
        <div className="doodle-peaceful-hills__cloud doodle-peaceful-hills__cloud--low" />
        <div className="doodle-peaceful-hills__cloud doodle-peaceful-hills__cloud--drift" />
        <div className="doodle-peaceful-hills__terrain">
          <img
            src={peacefulHillsImageUrl}
            alt=""
            className="doodle-peaceful-hills__hill-tile doodle-peaceful-hills__hill-tile--a"
            draggable={false}
          />
          <img
            src={peacefulHillsImageUrl}
            alt=""
            className="doodle-peaceful-hills__hill-tile doodle-peaceful-hills__hill-tile--b"
            draggable={false}
          />
        </div>
        <div className="doodle-peaceful-hills__light" />
        <div className="doodle-peaceful-hills__mist" />
      </div>
    </div>
  );
}
