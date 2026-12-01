import { useCallback, useRef, useState } from "react";
import { talentBriefCreateRefused } from "./talent-brief-submission";

/** Where a Human brief create goes: one unresolved create may live per target. */
export interface HumanCreateTarget {
  projectId: string;
  /** Best match is null. */
  preferredTalentId: string | null;
  /** The work item the brief starts from, when the composer was opened from one. */
  workItemId: string | null;
}

/** A Human brief create that went out and whose outcome is not known yet. */
export interface UnresolvedHumanCreate extends HumanCreateTarget {
  idempotencyKey: string;
  taskTypeId: string | null;
  /** The brief exists (its first message failed after it): no refusal can free it any more. */
  created: boolean;
  /**
   * An earlier attempt with this key ended without a known outcome (no response, a 5xx), so it may
   * have committed. A later refusal of a replay (say a 403 while access was briefly lost) answers
   * only that replay, never the earlier attempt, so it cannot free the key either.
   */
  uncertain: boolean;
}

function sameTarget(a: HumanCreateTarget, b: HumanCreateTarget): boolean {
  return a.projectId === b.projectId && a.preferredTalentId === b.preferredTalentId && a.workItemId === b.workItemId;
}

/**
 * The create a send must reuse: an unresolved one for the same project, talent and work item keeps
 * its key and type, whatever else changed (the text, files, the type field), so a create that did
 * commit is replayed instead of becoming a second brief. Another target is another create.
 */
export function matchUnresolvedHumanCreate(
  pending: UnresolvedHumanCreate | null,
  target: HumanCreateTarget,
): UnresolvedHumanCreate | null {
  if (!pending) return null;
  return sameTarget(pending, target) ? pending : null;
}

/**
 * Whether a failed send settled the create: only a definite refusal of a first attempt that made
 * no brief. A replay of an attempt with an unknown outcome stays unresolved whatever it is told.
 */
export function humanCreateSettledByError(pending: UnresolvedHumanCreate, error: unknown): boolean {
  return !pending.created && !pending.uncertain && talentBriefCreateRefused(error);
}

/**
 * Every unresolved Human create, one per target. Moving to another project or talent leaves the
 * earlier create in place, so coming back to it replays its key and type instead of making another
 * brief (#4990).
 */
export class UnresolvedHumanCreates {
  private readonly byTarget: UnresolvedHumanCreate[] = [];

  match(target: HumanCreateTarget): UnresolvedHumanCreate | null {
    return this.byTarget.find((pending) => sameTarget(pending, target)) ?? null;
  }

  /** Right before the create goes out: the target's unresolved create, or this new one. */
  bind(next: Omit<UnresolvedHumanCreate, "created" | "uncertain">): UnresolvedHumanCreate {
    const existing = this.match(next);
    if (existing) return existing;
    const bound: UnresolvedHumanCreate = { ...next, created: false, uncertain: false };
    this.byTarget.push(bound);
    return bound;
  }

  /**
   * The outcome of one attempt: a success (no `error`) settles the create; a failure settles it
   * only when it proves no brief exists, and otherwise marks the key as possibly committed.
   * Returns whether anything changed.
   */
  settle(create: UnresolvedHumanCreate, error?: unknown): boolean {
    const index = this.byTarget.indexOf(create);
    if (index < 0) return false;
    if (error !== undefined && !humanCreateSettledByError(create, error)) {
      if (create.uncertain || talentBriefCreateRefused(error)) return false;
      create.uncertain = true;
      return true;
    }
    this.byTarget.splice(index, 1);
    return true;
  }
}

/**
 * The Human composer's unresolved brief creates (#4990). Each outlives prompt edits, attempt
 * changes and target switches until its outcome is known: a success, or a definite refusal of a
 * first attempt. While one lives the task type field is locked for its target, since the type is
 * bound to the create's key.
 */
export function useUnresolvedHumanCreate() {
  const registryRef = useRef(new UnresolvedHumanCreates());
  // Bumped when a create is bound or settled, so the type field re-renders.
  const [, setRevision] = useState(0);
  const bump = useCallback(() => setRevision((revision) => revision + 1), []);

  const match = useCallback((target: HumanCreateTarget) => registryRef.current.match(target), []);

  const bind = useCallback(
    (next: Omit<UnresolvedHumanCreate, "created" | "uncertain">): UnresolvedHumanCreate => {
      const bound = registryRef.current.bind(next);
      bump();
      return bound;
    },
    [bump],
  );

  const markCreated = useCallback((create: UnresolvedHumanCreate) => {
    create.created = true;
  }, []);

  /** The outcome of one attempt is known: a success, or (with `error`) a failure. */
  const settle = useCallback(
    (create: UnresolvedHumanCreate, error?: unknown) => {
      if (registryRef.current.settle(create, error)) bump();
    },
    [bump],
  );

  /** The type field is locked for the target an unresolved create was sent to. */
  const lockedFor = (target: Omit<HumanCreateTarget, "projectId"> & { projectId: string | null }): boolean =>
    target.projectId !== null && registryRef.current.match({ ...target, projectId: target.projectId }) !== null;

  return { lockedFor, match, bind, markCreated, settle };
}
