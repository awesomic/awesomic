import { useEffect, useRef } from "react";
import { findTaskTypeBySlug } from "@/lib/explore-talent-intent";

/**
 * Pins the task type an Explore link names (`?task_type=<slug>`) once the client's catalog is read.
 * Applied once: a later mode switch or badge pick is the person's choice. A slug the catalog lacks
 * pins nothing.
 */
export function useExploreTaskTypePin(input: {
  taskTypeSlug: string | null;
  taskTypes: readonly { id: string; slug: string | null }[] | undefined;
  pin: (taskTypeId: string) => void;
}): void {
  const { taskTypeSlug, taskTypes, pin } = input;
  const settledRef = useRef(false);
  useEffect(() => {
    if (settledRef.current || !taskTypeSlug || !taskTypes) return;
    settledRef.current = true;
    const taskType = findTaskTypeBySlug(taskTypes, taskTypeSlug);
    if (taskType) pin(taskType.id);
  }, [taskTypeSlug, taskTypes, pin]);
}
