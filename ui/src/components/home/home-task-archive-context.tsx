import { createContext, type ReactNode, use } from "react";
import type { HomeTask } from "@/api/home";

type ArchiveTask = (task: HomeTask) => void;

const HomeTaskArchiveContext = createContext<ArchiveTask | null>(null);

/** Gives every Home card menu the board's archive action without threading it through the columns. */
export function HomeTaskArchiveProvider({ archive, children }: { archive: ArchiveTask; children: ReactNode }) {
  return <HomeTaskArchiveContext value={archive}>{children}</HomeTaskArchiveContext>;
}

/**
 * The archive action for a person's card, or null for an agent's. The server derives `source`:
 * a Talent task, a match pending or a teammate's task reads "human" (`work-item-board.ts`).
 */
export function useHomeTaskArchive(task: HomeTask): (() => void) | null {
  const archive = use(HomeTaskArchiveContext);
  if (!archive || task.source !== "human") return null;
  return () => archive(task);
}
