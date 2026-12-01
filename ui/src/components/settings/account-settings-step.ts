/** What the panel is showing right now, so its host renders exactly one header for it. */
export interface AccountSettingsNavigation {
  title: string;
  description: string;
  /** Present on every level below the account form; the host renders the back affordance. */
  onBack?: () => void;
  /** Names the level onBack returns to, so the control reads "Back to Memory". */
  backTo?: string;
  /** True while the step has a request in flight; hosts disable the back control so it cannot be abandoned. */
  backDisabled?: boolean;
}

export const ACCOUNT_SETTINGS_ROOT_TITLE = "Account Settings";
export const ACCOUNT_SETTINGS_ROOT_DESCRIPTION = "Profile identity and visibility.";

/** The levels inside `/settings/account`. The account root carries no section. */
export type AccountSettingsView = "account" | "memory" | "import" | "delete";

/** Query key that deep-links a settings level, so Memory has its own URL and the browser Back button leaves it. */
export const SETTINGS_SECTION_PARAM = "section";

const SECTION_FOR_VIEW: Record<Exclude<AccountSettingsView, "account">, string> = {
  memory: "memory",
  import: "import-memory",
  delete: "delete-account",
};
const VIEW_FOR_SECTION: Record<string, AccountSettingsView> = {
  memory: "memory",
  "import-memory": "import",
  "delete-account": "delete",
};

/** The `?section=` value for a level, or null for the account root (which clears the param). */
export function sectionParamForView(view: AccountSettingsView): string | null {
  return view === "account" ? null : SECTION_FOR_VIEW[view];
}

/** The level a `?section=` value selects; an absent or unknown value is the account root. */
export function viewForSectionParam(section: string | null | undefined): AccountSettingsView {
  return (section && VIEW_FOR_SECTION[section]) || "account";
}

const PARENT_VIEW: Record<Exclude<AccountSettingsView, "account">, AccountSettingsView> = {
  memory: "account",
  import: "memory",
  delete: "account",
};

/** The level a step's Back returns to; the account root has none. */
export function parentView(view: AccountSettingsView): AccountSettingsView | null {
  return view === "account" ? null : PARENT_VIEW[view];
}

/** History state a forward step records, so stepping back up can pop that entry instead of pushing a new one. */
export interface AccountStepHistoryState {
  accountStepParent: AccountSettingsView;
}

/** True when the current history entry was pushed by a forward step from `target`, so Back to it is a pop. */
export function isPushedFrom(state: unknown, target: AccountSettingsView): boolean {
  return (
    typeof state === "object" &&
    state !== null &&
    (state as Partial<AccountStepHistoryState>).accountStepParent === target
  );
}
