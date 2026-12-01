import { EXPLORE_PATH, NEW_TASK_RESPONSIBILITY_PARAM } from "./new-task-path";

/** The Marketplace's Match Now links (Marketplace PR 6485) name a task type by its slug. */
export const EXPLORE_TASK_TYPE_PARAM = "task_type";
/** The talent by Marketplace username: Studio cannot resolve it, so it only rides along through sign-up. */
const PREFERRED_TALENT_PARAM = "preferred_talent";
/** The talent by Marketplace user id; the composer keeps it only while it is pickable. */
const TALENT_ID_PARAM = "talentId";

/** A Marketplace user id, as the worker accepts it for `preferred_talent_id`. */
const TALENT_ID_PATTERN = /^[1-9][0-9]{0,19}$/;
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const TASK_TYPE_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_TASK_TYPE_SLUG_LENGTH = 64;

/** What an Explore link asks of the composer's Human mode. */
export interface ExploreTalentIntent {
  /** Open the composer on Human. */
  human: boolean;
  talentId: string | null;
  taskTypeSlug: string | null;
}

function talentIdOf(raw: string | null): string | null {
  return raw && TALENT_ID_PATTERN.test(raw) ? raw : null;
}

function taskTypeSlugOf(raw: string | null): string | null {
  return raw && raw.length <= MAX_TASK_TYPE_SLUG_LENGTH && TASK_TYPE_SLUG_PATTERN.test(raw) ? raw : null;
}

/**
 * Reads the Explore query once: `responsibility=human`, a `talentId` or a `task_type` opens Human.
 * `preferred_talent` (a username) is ignored. A malformed value is dropped, never an error.
 */
export function readExploreTalentIntent(params: URLSearchParams): ExploreTalentIntent {
  const talentId = talentIdOf(params.get(TALENT_ID_PARAM));
  const taskTypeSlug = taskTypeSlugOf(params.get(EXPLORE_TASK_TYPE_PARAM));
  const human = params.get(NEW_TASK_RESPONSIBILITY_PARAM) === "human" || talentId !== null || taskTypeSlug !== null;
  return { human, talentId, taskTypeSlug };
}

/** The Explore address that brings a Match Now visitor back to the same picks after signing up; null without any. */
export function exploreTalentReturnTo(params: URLSearchParams): string | null {
  const carried = new URLSearchParams();
  const taskTypeSlug = taskTypeSlugOf(params.get(EXPLORE_TASK_TYPE_PARAM));
  const talentId = talentIdOf(params.get(TALENT_ID_PARAM));
  const username = params.get(PREFERRED_TALENT_PARAM);
  if (taskTypeSlug) carried.set(EXPLORE_TASK_TYPE_PARAM, taskTypeSlug);
  if (username && USERNAME_PATTERN.test(username)) carried.set(PREFERRED_TALENT_PARAM, username);
  if (talentId) carried.set(TALENT_ID_PARAM, talentId);
  return carried.size > 0 ? `${EXPLORE_PATH}?${carried.toString()}` : null;
}

/** The catalog's task type for a Marketplace slug; null when the client's catalog has none. */
export function findTaskTypeBySlug<T extends { slug: string | null }>(
  taskTypes: readonly T[],
  slug: string | null,
): T | null {
  if (!slug) return null;
  return taskTypes.find((taskType) => taskType.slug === slug) ?? null;
}
