import { useEffect, useMemo, useState } from "react";
import { setTaskNotificationFollowing } from "../api/tasks";
import { useTaskStore } from "../stores/task-store";

export type TaskNotificationFollowSave = (taskId: string, following: boolean) => Promise<{ following: boolean }>;

export interface TaskNotificationFollowMutationOptions {
  prepare?: (signal: AbortSignal) => Promise<void>;
  isCurrent?: () => boolean;
}

export interface TaskNotificationFollowMutationResult {
  applied: boolean;
  following: boolean;
}

export interface TaskNotificationFollowingController {
  taskId: string;
  following: boolean;
  busy: boolean;
  mutate: (
    following: boolean,
    options?: TaskNotificationFollowMutationOptions,
  ) => Promise<TaskNotificationFollowMutationResult>;
}

interface CoordinatorView {
  mirror: (following: boolean) => void;
  setBusy: (busy: boolean) => void;
}

interface ActiveMutation {
  revision: number;
  following: boolean;
  controller: AbortController;
  optimisticEchoPending: boolean;
}

async function awaitPreparation(
  prepare: ((signal: AbortSignal) => Promise<void>) | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  if (signal.aborted) return false;
  if (!prepare) return true;

  let onAbort: (() => void) | null = null;
  const aborted = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const prepared = Promise.resolve()
    .then(() => prepare(signal))
    .then(() => true as const);
  try {
    return await Promise.race([prepared, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * One page-local authority for every follow/unfollow writer for a task.
 * Mutations are sent in invocation order, while only the newest revision may
 * update visible state. The confirmed value follows serialized server writes,
 * so a failed newer intent rolls back to the last server result, not to a stale
 * optimistic value.
 */
export class TaskNotificationFollowMutationCoordinator {
  private readonly taskId: string;
  private readonly save: TaskNotificationFollowSave;
  private readonly view: CoordinatorView;
  private confirmedFollowing: boolean;
  private revision = 0;
  private queue: Promise<void> = Promise.resolve();
  private active: ActiveMutation | null = null;
  private disposed = false;

  constructor(input: {
    taskId: string;
    following: boolean;
    save: TaskNotificationFollowSave;
    view: CoordinatorView;
  }) {
    this.taskId = input.taskId;
    this.confirmedFollowing = input.following;
    this.save = input.save;
    this.view = input.view;
  }

  syncExternal(following: boolean): void {
    if (this.disposed) return;
    if (this.active?.following === following && this.active.optimisticEchoPending) {
      this.active.optimisticEchoPending = false;
      return;
    }
    this.supersede();
    this.confirmedFollowing = following;
    this.view.mirror(following);
  }

  mutate(
    following: boolean,
    options: TaskNotificationFollowMutationOptions = {},
  ): Promise<TaskNotificationFollowMutationResult> {
    if (this.disposed) return Promise.resolve({ applied: false, following: this.confirmedFollowing });

    this.active?.controller.abort();
    const revision = ++this.revision;
    const controller = new AbortController();
    const active: ActiveMutation = {
      revision,
      following,
      controller,
      optimisticEchoPending: true,
    };
    this.active = active;
    this.view.mirror(following);
    this.view.setBusy(true);

    const run = this.queue
      .catch(() => undefined)
      .then(async (): Promise<TaskNotificationFollowMutationResult> => {
        if (!this.isCurrent(active, options)) return this.finishStale(active);
        try {
          if (!(await awaitPreparation(options.prepare, controller.signal))) return this.finishStale(active);
          if (!this.isCurrent(active, options)) return this.finishStale(active);

          const saved = await this.save(this.taskId, following);
          if (this.disposed) return { applied: false, following: saved.following };
          this.confirmedFollowing = saved.following;
          if (!this.isCurrent(active, options)) return this.finishStale(active);

          this.view.mirror(saved.following);
          this.finish(active);
          return { applied: true, following: saved.following };
        } catch (error) {
          if (!this.isCurrent(active, options)) {
            return this.finishStale(active);
          }
          this.view.mirror(this.confirmedFollowing);
          this.finish(active);
          throw error;
        }
      });
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private supersede(): void {
    if (this.disposed) return;
    this.revision += 1;
    this.active?.controller.abort();
    this.active = null;
    this.view.setBusy(false);
  }

  dispose(): void {
    if (this.disposed) return;
    this.supersede();
    this.disposed = true;
  }

  private isCurrent(active: ActiveMutation, options: TaskNotificationFollowMutationOptions): boolean {
    return (
      !this.disposed &&
      this.active === active &&
      this.revision === active.revision &&
      !active.controller.signal.aborted &&
      (options.isCurrent?.() ?? true)
    );
  }

  private finish(active: ActiveMutation): void {
    if (this.active !== active) return;
    this.active = null;
    this.view.setBusy(false);
  }

  private finishStale(active: ActiveMutation): TaskNotificationFollowMutationResult {
    if (this.active === active) {
      this.view.mirror(this.confirmedFollowing);
      this.finish(active);
    }
    return { applied: false, following: this.confirmedFollowing };
  }
}

export function useTaskNotificationFollowing(input: {
  taskId: string;
  following: boolean;
  identityKey: string;
  save?: TaskNotificationFollowSave;
}): TaskNotificationFollowingController {
  const { taskId, identityKey } = input;
  const ownerKey = `${identityKey}:${taskId}`;
  const save = input.save ?? setTaskNotificationFollowing;
  const updateTask = useTaskStore((state) => state.updateTask);
  const [view, setView] = useState({ ownerKey, following: input.following, busy: false });
  const visible = view.ownerKey === ownerKey ? view : { ownerKey, following: input.following, busy: false };

  // biome-ignore lint/correctness/useExhaustiveDependencies: identity changes must replace the coordinator, while following prop changes are synchronized without rebuilding it.
  const coordinator = useMemo(
    () =>
      new TaskNotificationFollowMutationCoordinator({
        taskId,
        following: input.following,
        save,
        view: {
          mirror(next) {
            setView((current) =>
              current.ownerKey === ownerKey
                ? { ...current, following: next }
                : { ownerKey, following: next, busy: false },
            );
            updateTask(taskId, { notificationFollowing: next });
          },
          setBusy(next) {
            setView((current) =>
              current.ownerKey === ownerKey
                ? { ...current, busy: next }
                : { ownerKey, following: input.following, busy: next },
            );
          },
        },
      }),
    [ownerKey, save, taskId, updateTask],
  );

  useEffect(() => {
    coordinator.syncExternal(input.following);
  }, [coordinator, input.following]);

  useEffect(() => () => coordinator.dispose(), [coordinator]);

  return useMemo(
    () => ({
      taskId,
      following: visible.following,
      busy: visible.busy,
      mutate: coordinator.mutate.bind(coordinator),
    }),
    [coordinator, taskId, visible.busy, visible.following],
  );
}
