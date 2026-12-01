import { CircleCheck, CircleDashed, CircleDot, type LucideIcon } from "lucide-react";
import { HOME_COLUMN_LABELS, type HomeColumn } from "@/api/home";

/** How each My Tasks column presents itself: its label, its empty sentence and its icon. */
export const HOME_COLUMN_PRESENTATION: Record<HomeColumn, { label: string; empty: string; icon: LucideIcon }> = {
  on_hold: { label: HOME_COLUMN_LABELS.on_hold, empty: "Nothing is on hold", icon: CircleDashed },
  active: { label: HOME_COLUMN_LABELS.active, empty: "No work in progress", icon: CircleDot },
  done: { label: HOME_COLUMN_LABELS.done, empty: "No completed tasks", icon: CircleCheck },
};
