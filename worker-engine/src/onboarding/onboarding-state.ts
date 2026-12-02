import { ValidationError } from "@/shared/index.ts";

export const ONBOARDING_FLAG_KEYS = ["welcome", "tasks_split_v1", "invite_team"] as const;
export type OnboardingFlagKey = (typeof ONBOARDING_FLAG_KEYS)[number];

export const ONBOARDING_FLAG_STATUSES = ["done", "skipped"] as const;
export type OnboardingFlagStatus = (typeof ONBOARDING_FLAG_STATUSES)[number];

export interface OnboardingFlag {
  status: OnboardingFlagStatus;
  at: string;
}

export type OnboardingState = Partial<Record<OnboardingFlagKey, OnboardingFlag>>;

const FLAG_KEYS = new Set<string>(ONBOARDING_FLAG_KEYS);
const FLAG_STATUSES = new Set<string>(ONBOARDING_FLAG_STATUSES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFlagKey(key: string): key is OnboardingFlagKey {
  return FLAG_KEYS.has(key);
}

function isFlagStatus(value: unknown): value is OnboardingFlagStatus {
  return typeof value === "string" && FLAG_STATUSES.has(value);
}

export function parseOnboardingPatch(body: unknown, now: Date): OnboardingState {
  if (!isRecord(body)) {
    throw new ValidationError("onboarding update must be a JSON object", { body: "must be a JSON object" });
  }
  const set: OnboardingState = {};
  const at = now.toISOString();
  for (const [key, value] of Object.entries(body)) {
    if (!isFlagKey(key)) throw new ValidationError(`unknown onboarding key: ${key}`, { [key]: "unknown key" });
    if (!isFlagStatus(value)) {
      throw new ValidationError(`${key} must be one of ${ONBOARDING_FLAG_STATUSES.join(", ")}`, {
        [key]: "invalid status",
      });
    }
    set[key] = { status: value, at };
  }
  if (Object.keys(set).length === 0) {
    throw new ValidationError("onboarding update is empty", { body: "nothing to update" });
  }
  return set;
}

function parseJsonb(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

export function parseStoredOnboarding(raw: unknown): OnboardingState {
  const stored = parseJsonb(raw);
  if (!isRecord(stored)) return {};
  const state: OnboardingState = {};
  for (const key of ONBOARDING_FLAG_KEYS) {
    const flag = stored[key];
    if (isRecord(flag) && isFlagStatus(flag.status) && typeof flag.at === "string") {
      state[key] = { status: flag.status, at: flag.at };
    }
  }
  return state;
}
