import { ToggleGroup, ToggleGroupItem } from "../ui";
import { cn } from "../ui/cn";
import { MY_TASKS_SOURCES, type MyTasksSource } from "./my-tasks-rail-model";
import {
  segmentedItemVariants,
  segmentedThumbVariants,
  segmentedTrackVariants,
} from "./responsibility-segmented-control";

/** The Human | Agent tab inside the My tasks section, matching the My tasks board. */
export function MyTasksSourceTabs({
  value,
  onChange,
  className,
}: {
  value: MyTasksSource;
  onChange: (value: MyTasksSource) => void;
  className?: string;
}) {
  const index = MY_TASKS_SOURCES.findIndex((source) => source.value === value);
  return (
    <div className={cn("pb-1 pt-1.5 group-data-[collapsible=icon]:hidden", className)}>
      <ToggleGroup
        type="single"
        value={value}
        onValueChange={(next) => {
          const chosen = MY_TASKS_SOURCES.find((source) => source.value === next);
          if (chosen) onChange(chosen.value);
        }}
        aria-label="Show tasks from"
        className={cn(segmentedTrackVariants({ size: "adaptive" }), "w-full grid-cols-2")}
      >
        <span
          aria-hidden="true"
          className={segmentedThumbVariants({ size: "adaptive" })}
          style={{ width: "calc((100% - 4px) / 2)", transform: `translateX(${index * 100}%)` }}
        />
        {MY_TASKS_SOURCES.map(({ value: source, label }) => (
          <ToggleGroupItem key={source} value={source} className={segmentedItemVariants({ size: "adaptive" })}>
            <span className="truncate">{label}</span>
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </div>
  );
}
