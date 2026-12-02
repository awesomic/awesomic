import { EXPLORE_PATH, isExplorePath } from "../new-task-path";

export type OnboardingFlagStatus = "done" | "skipped";

export interface OnboardingFlag {
  status: OnboardingFlagStatus;
  at: string;
}

export interface OnboardingState {
  welcome?: OnboardingFlag;
  /** `invite_team` on the wire: the "bring your team?" card shown once while a self-hosted owner's first answer builds. */
  inviteTeam?: OnboardingFlag;
}

/** The flags this app reads; the server keeps others (e.g. `tasks_split_v1`) that are not shown here. */
export const ONBOARDING_FLAG_KEYS = ["welcome", "inviteTeam"] as const;
export type OnboardingFlagKey = (typeof ONBOARDING_FLAG_KEYS)[number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFlagStatus(value: unknown): value is OnboardingFlagStatus {
  return value === "done" || value === "skipped";
}

export function parseOnboardingState(raw: unknown): OnboardingState | undefined {
  if (!isRecord(raw)) return undefined;
  const result: OnboardingState = {};
  for (const key of ONBOARDING_FLAG_KEYS) {
    const flag = raw[key];
    if (isRecord(flag) && isFlagStatus(flag.status) && typeof flag.at === "string") {
      result[key] = { status: flag.status, at: flag.at };
    }
  }
  return result;
}

export function needsWelcome(state: OnboardingState | undefined): boolean {
  return state !== undefined && state.welcome === undefined;
}

export function withOnboardingFlag(
  state: OnboardingState,
  key: OnboardingFlagKey,
  status: OnboardingFlagStatus,
  at: string,
): OnboardingState {
  return { ...state, [key]: { status, at } };
}

export function withWelcome(state: OnboardingState, status: OnboardingFlagStatus, at: string): OnboardingState {
  return { ...state, welcome: { status, at } };
}

const WELCOME_REPLAY_PARAM = "welcome";
const WELCOME_REPLAY_VALUE = "replay";

/** Where the account menu's "Replay welcome" goes: the New task page with the stories open again. */
export const WELCOME_REPLAY_PATH = `${EXPLORE_PATH}?${WELCOME_REPLAY_PARAM}=${WELCOME_REPLAY_VALUE}`;

/**
 * Replaying from /new replaces the entry instead of pushing a second /new, so Back
 * after the stories close leaves the page rather than landing on the same /new.
 */
export function welcomeReplayReplacesEntry(pathname: string): boolean {
  return isExplorePath(pathname);
}

export function isWelcomeReplay(params: URLSearchParams): boolean {
  return params.get(WELCOME_REPLAY_PARAM) === WELCOME_REPLAY_VALUE;
}

/** The same query without the replay request, so a reload doesn't reopen the stories. */
export function withoutWelcomeReplay(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete(WELCOME_REPLAY_PARAM);
  return next;
}
