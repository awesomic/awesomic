import type { StateStorage } from "zustand/middleware";

/**
 * Central registry for all client-side storage keys.
 *
 * Keep keys in sync with any `persist(...)` config names in zustand stores.
 * The specific naming of existing keys is preserved for backward compatibility
 * with deployed user sessions — do NOT rename without a migration path.
 */

export const STORAGE_KEYS = {
  /** JWT bearer token — localStorage */
  authToken: "somic_auth_token",
  /** Last authenticated user — localStorage. Used as a stale seed while the session revalidates. */
  cachedUser: "somic.cached_user",
  /** Original admin token while impersonating a user — sessionStorage. */
  impersonationAdminToken: "somic.impersonation.admin_token",
  /** Original admin identity while impersonating a user — sessionStorage. */
  impersonationAdminUser: "somic.impersonation.admin_user",
  /** Active task id — localStorage (zustand persist) */
  activeTask: "somic-active-task",
  /** Cached task list — localStorage (zustand persist) */
  tasks: "somic.tasks",
  /** Cached sidebar projects — localStorage (zustand persist) */
  sidebarNavigation: "somic.sidebar_navigation",
  /** Cached projects list — localStorage (zustand persist) */
  projects: "somic.projects",
  /** Chat messages per task — sessionStorage (zustand persist) */
  chat: "somic-chat-v2",
  /** Server-provided manual compaction cooldown deadline — sessionStorage. */
  manualCompactionCooldownDeadline: "somic.manual_compaction_cooldown_deadline",
  /**
   * Prefix of `<prefix>:<userId>` — idempotency key of an in-app purchase whose outcome is not known
   * yet — localStorage. Kept on logout on purpose: it is a nonce, and losing it could charge twice.
   */
  billingPendingPurchase: "somic.billing.pending_purchase",
  talentTrialPurchase: "talent-trial",
  talentTrialConfirmation: "talent-trial-confirmation",
  /** The billing owner's Stripe publishable key — public by design — so a bank check can load Stripe. */
  billingStripePublishableKey: "somic.billing.stripe_publishable_key",
  /** Variation prefs + completed variants — localStorage (zustand persist) */
  variationPrefs: "somic-variation-prefs",
  /** Canvas pan/zoom per task — sessionStorage */
  canvasState: "somic-canvas-state-v1",
  /** Studio layout chat panel width — localStorage */
  chatWidth: "somic-chat-width",
  /** Chat split-view right-panel width fraction (0..1) — localStorage. Machine-level UI pref. */
  chatSplitPanelFraction: "somic.chat_split_panel_fraction",
  /** Left navigation zone, `tasks` | `messages` — localStorage. */
  sidebarZone: "somic.sidebar_zone",
  /** Open section of the two-level left navigation (`tasks` | `messages` | …) — localStorage. */
  navSection: "somic.nav.section",
  /** The "Need a human touch?" bar a team member sees was closed — localStorage. */
  bringTalentMemberPromptDismissed: "somic.bring_talent.member_prompt_dismissed",
  /** The one-time "navigation moved" note was dismissed — localStorage. */
  navHintDismissed: "somic.nav.hint_dismissed",
  /**
   * Prefix of `<prefix>:<userId>` — the person closed the Black Friday banner (`"1"`) — localStorage. Kept on
   * logout on purpose: a view preference keyed by the person's own id, no user data.
   */
  blackFridayBannerDismissed: "somic.black_friday.banner_dismissed",
  /**
   * Prefix of `<prefix>:<userId>` — the person has opened the Black Friday page once, so the rail's attention dot
   * stays off (`"1"`) — localStorage. Kept on logout on purpose, like the banner choice.
   */
  blackFridayPageSeen: "somic.black_friday.page_seen",
  /** Admin profile actions whose outcome is unknown, per person and action — sessionStorage. Holds user ids, cleared on logout. */
  adminProfilePendingAttempts: "somic.admin_profile.pending_attempts",
  adminOperationsAttemptExpected: "somic.admin_operations.attempt_expected",
  /** Last page open in each rail section, stored as `<prefix>:<section>` — sessionStorage. Holds ids, cleared on logout. */
  navLastRoute: "somic.nav.last_route",
  /** Folded Chats sections, one key per section: `.recents`, `.agents`, `.direct`, `.groups`, and `.pinned.<zone>` for the Pinned section — localStorage. */
  messagesSectionCollapsed: "somic.messages_section_collapsed",
  /** Personal desktop sidebar width in pixels — localStorage. Machine-level UI pref. */
  personalSidebarWidth: "somic.personal_sidebar_width",
  /** Code editor onboarding hint seen — localStorage */
  codeEditorHintSeen: "somic-code-editor-hint-seen",
  /** Editor mode (preview | code) — localStorage */
  editorMode: "somic-editor-mode",
  /** Preferred prompt microphone device id — localStorage, machine-level hardware preference. */
  promptAudioInputDevice: "somic.prompt_audio_input_device",
  /** Preview manifests + selected page (per run) + stale-timestamps — sessionStorage */
  previewManifests: "somic-preview-manifests-v1",
  /** Unsubmitted PromptBar text for new-task mode (activeTaskId === null) — localStorage */
  newTaskDraftText: "somic-new-task-draft-text",
  /** Pending Explore chips across an app OAuth round trip — sessionStorage. */
  pendingExploreAttachments: "somic.pending_explore_attachments",
  /** Unsubmitted chat composer text, per task (zustand persist map) — localStorage, user-scoped. */
  agentDraftText: "somic-agent-draft-text-v1",
  /**
   * The account id whose unsent drafts the ordinary draft keys hold — localStorage.
   * Not user data itself: it is the proof that lets the account that wrote them
   * read them back, and stops any other account from reading or writing over
   * them. It is written on every handoff between accounts and cleared when the
   * session ends for good.
   */
  expiredSessionDraftOwner: "somic-expired-session-draft-owner",
  /** Legacy-compatible marker that the `/new` intro attempted playback — localStorage. */
  newTaskBackgroundDate: "somic.new_task.background_date",
  /** Privacy-bounded docs CTA attribution until its first accepted generation — sessionStorage. */
  docsConversionAttribution: "somic-docs-conversion-attribution",
  /** Retired signup offer code from a share link; kept only so logout clears it. */
  runtimeSignupOfferLegacy: "somic.runtime_signup_offer",
  /** My Tasks Agent / Human switch — localStorage, user-scoped (`home-task-source.ts`). */
  homeTaskSource: "somic.home_task_source",
  /** Last visited project ID — localStorage. Used for post-login redirect (FINAL-PLAN §4.4 T1.B.5). */
  lastProjectId: "somic.last_project_id",
  /** Project drawer width — localStorage. Machine-level UI pref. */
  projectDrawerWidth: "somic.project_drawer_width",
  /** Project workspace chat split width percentage — localStorage. Machine-level UI pref. */
  projectChatSplit: "somic.project_chat_split",
  /** Project workspace context rail (right) split width percentage — localStorage. Machine-level UI pref. */
  projectRailSplit: "somic.project_rail_split",
  /** Project workspace chat collapsed state — localStorage. Machine-level UI pref. */
  projectChatCollapsed: "somic.project_chat_collapsed",
  /** Project-scoped archived generation chat ids — localStorage. */
  projectArchivedChats: "somic.project_archived_chats",
  /** The notes typed at a brief's Ready, per task (`somic:brief-notes:{taskId}`) — localStorage. User data. */
  briefNotes: "somic:brief-notes",
  /** ProjectPage tasks-section collapsed state — localStorage. Machine-level UI pref. */
  projectTasksDrawer: "somic.project_tasks_drawer_open",
  /** Selected view mode on /projects/:id — canvas or list (Sprint 3 §3). */
  projectViewMode: "somic.project_view_mode",
  /** Project rail order + collapsed project ids — localStorage, user-scoped. */
  projectRailPreferences: "somic.project_rail_preferences",
  /** Top-level Projects section disclosure — localStorage, user-scoped. */
  projectRailSectionCollapsed: "somic.rail.projects.collapsed",
  /** Top-level Recents section disclosure — localStorage, user-scoped. */
  recentsRailSectionCollapsed: "somic.rail.recents.collapsed",
  /** My tasks sidebar section: open, chosen All/Agent/Human tab and open columns — localStorage, user-scoped. */
  myTasksRail: "somic.rail.my_tasks",
  recentsFilter: "somic.recents_filter",
  /** Recents search text — sessionStorage, so returning from a chat keeps the results; cleared on logout. */
  recentsSearch: "somic.recents_search",
  projectsFilter: "somic.projects_filter",
  projectsViewMode: "somic.projects_view_mode",
  /** Unified Files-tab view (grid | list) for the merged Files/Canvas tab (§27 F1) — localStorage, machine-level UI pref. */
  filesViewMode: "somic.files_view_mode",
  /** Active project-scoped Files folder location — localStorage, cleared on logout. */
  filesNavigation: "somic.files_navigation",
  /** Open Studio tabs — localStorage (zustand persist). */
  studioTabs: "somic.studio_tabs",
  /** Per-device positions for virtual Figma frame tiles on the canvas — localStorage (zustand persist). */
  figmaFramePositions: "somic.figma_frame_positions",
  /** Per-file preview choices (device mode, dismissed phone-screen hint) — localStorage (zustand persist). */
  previewFilePrefs: "somic.preview_file_prefs",
  /** Last dashboard pathname the user was on (`/recents` or `/projects`) — sessionStorage. Drives the project page Back button so it returns to the section the user came from. */
  lastDashboard: "somic.last_dashboard",
  /** Agent provider preference (claude | codex) — localStorage, user-scoped. */
  userPreferences: "somic.user_preferences",
  /** Selected model id for the agent composer — localStorage, user-scoped. */
  agentModel: "somic.agent_model",
  /** Selected reasoning level for the agent composer — localStorage, user-scoped. */
  agentReasoning: "somic.agent_reasoning",
  /** Selected default image model id — localStorage, user-scoped. */
  agentImageModel: "somic.agent_image_model",
  /** Optimistic per-user skill like map `{ [slug]: true }` — localStorage. */
  skillLikes: "somic.skill_likes",
  /** Optimistic per-user installed override `{ [slug]: boolean }` — localStorage. */
  skillInstalled: "somic.skill_installed",
  /** Inbox read receipts `{ [taskId]: acknowledgedActivityIso }` — localStorage, user-scoped. */
  inboxReadState: "somic.inbox_read_state",
  /** Comments-seen receipts `{ [taskId]: lastSeenIso }` — localStorage, user-scoped. */
  commentSeenState: "somic.comment_seen_state",
  /** Opaque per-browser id for anonymous guests on public previews — localStorage. */
  guestId: "somic.guest_id",
  /** Display name a guest typed for their public-preview comments — localStorage. */
  guestName: "somic.guest_name",
  /** One-shot Trends "Copy design" intent (gallery itemId + TTL) stashed by an anon user, resumed after auth — localStorage. Intentionally NOT in the sign-in wipe set: it names a public gallery item, not account data, and it has to outlive the principal change that runs before the redirect which consumes it. */
  trendsCloneIntent: "somic.trends_clone_intent",
  /** One-shot first prompt a signed-out visitor sent with "Start creating" (text + TTL), resumed after auth — localStorage. Intentionally NOT in the sign-in wipe set, for the same reason as `trendsCloneIntent`: the email-verification link opens a fresh page that has only this to restore the prompt from. */
  pendingStartPrompt: "somic.pending_start_prompt",
  /** The nonce of the pending start prompt this tab made — sessionStorage, so another tab or a later visitor does not hold it. A tab that did not make the stash takes it only when the signed-in email is the one the sign-up form named. */
  pendingStartClaim: "somic.pending_start_claim",
  /** Last attempted frontend build refresh — sessionStorage, machine-scoped loop guard. */
  appUpdateReloadAttempt: "somic.app_update_reload_attempt",
  /** One-shot internal return path (share-preview URL + TTL) stashed before login, resumed after auth — localStorage. Intentionally NOT in the logout-clear set: the "switch account" flow stashes then logs out, and the intent (internal-path-only, TTL-bounded, consumed once) must survive that clear. */
  shareReturnIntent: "somic.share_return_intent",
  /** A sign-in QR request scanned while signed out, kept through a social sign-in round trip (2 min) — sessionStorage. */
  qrHeldApproval: "somic.qr_held_approval",
  /** One-shot OAuth consent return path; kept across logout for account switching and email verification. */
  connectReturnToIntent: "somic.connect_return_to_intent",
  /** One-shot path a guarded route handed to the sign-in page; kept across the email-verification hop. */
  authReturnTo: "somic.auth_return_to",
  /** One-shot page a GitHub connection started on, kept across GitHub's App install hop (30 min) — sessionStorage. */
  githubConnectReturn: "somic.github_connect_return",
  /**
   * Selected Trends sort (curated | newest | oldest) — localStorage, user-scoped. Default is "newest" when unset.
   * `.v2`: the default moved from curated to newest, so a "curated" left over from the old default must not pin it.
   */
  trendsSortBy: "somic.trends_sort_by.v2",
  /** Pre-`.v2` Trends sort. Never read; listed only so logout still clears it. */
  trendsSortByLegacy: "somic.trends_sort_by",
  /**
   * The marketing campaign this tab last recorded, or "" once Studio loaded in it without one —
   * sessionStorage. A later load (the silent Marketplace sign-in's return, a social sign-in, a
   * checkout, a reload) is not a new arrival: its referrer and the same campaign coming back
   * record no second touchpoint (`mkt-visitor.ts`). Kept on logout on purpose: it describes the
   * tab, not the person.
   */
  mktLandingInTab: "somic.mkt_landing_in_tab",
  /**
   * The landing's ad click ids as JSON until the worker confirms it saved the
   * click cookies — sessionStorage. A page that leaves before the save lands (the silent
   * Marketplace sign-in, a reload) re-posts them on its next boot, so the sign-up still finds the
   * cookies. Cleared once saved.
   */
  adClicksUnsaved: "somic.ad_clicks_unsaved",
  /** This tab already made its one silent Marketplace sign-in attempt — sessionStorage, loop guard. */
  marketplaceSilentSignInAttempted: "somic.marketplace_silent_sign_in_attempted",
  /**
   * The email of a sign-in, or of a session that just ended, that may have to verify its access
   * (an account a Marketplace sync claimed) — sessionStorage. Survives the session's retirement on
   * purpose: `/login` reads it to send that person to `/verify-access`, which masks and resends to it.
   */
  verifyAccessEmail: "somic.verify_access_email",
  /** The user signed out here: no silent Marketplace sign-in until they sign in again — localStorage. Kept on logout on purpose. */
  marketplaceSignedOut: "somic.marketplace_signed_out",
  /** Which signed-in session may keep unsent Talent chat messages; every sign-out and account switch wipes it. */
  humanUnsentSession: "somic.human_unsent_session",
  /**
   * User ids that answered the task notification prompt on this device `string[]` —
   * localStorage. Kept on logout on purpose: the prompt asks each person once per
   * device, and a sign-out or expired session must not reopen that question.
   */
  taskPushPromptAnswers: "somic.task_push_prompt_answers",
  /** Legacy per-task prompt dismissals, replaced by `taskPushPromptAnswers`; kept only so logout clears it. */
  taskPushPromptDismissalsLegacy: "somic.task_push_prompt_dismissals",
  /**
   * The account id (with its hide-preview choice) whose notifications were on here
   * when signed-in state was last wiped — localStorage. Kept on logout on purpose: it lets that same person get
   * their device back without a first-time ask. Turning notifications off clears it.
   */
  pushDeviceOwner: "somic.push_device_owner",
  /**
   * Prefix of `<prefix>:<adminId>` — the columns that admin picked for Admin → Users (`string[]`) —
   * localStorage. Kept on logout on purpose: a view preference keyed by the admin's own id, no user data.
   */
  adminUserTableColumns: "somic.admin_user_table_columns",
  /** Admin → Users row density, `comfortable` or `compact` — localStorage. A view preference, no user data. */
  adminUserTableDensity: "somic.admin_user_table_density",
  /**
   * Prefix of `<prefix>:<adminId>` — the columns that admin picked for Admin → Operations → Tasks (`string[]`) —
   * localStorage. Kept on logout on purpose: a view preference keyed by the admin's own id, no user data.
   */
  adminOperationsTaskColumns: "somic.admin_operations_task_columns",
  adminOperationsProjectColumns: "somic.admin_operations_project_columns",
} as const;

/**
 * The prefix of the key that holds the drafts of an account that is not signed in
 * right now, parked under its own id — localStorage. Not the signed-in account's
 * user data: it is where an account's unsent work waits until that account comes
 * back, so no other account can read it or write over it. The ordinary draft keys
 * stay free for the account that is signed in.
 *
 * The prefix is owned here, next to the key it builds: the sweep that removes
 * every account's parked drafts has to clear exactly what this builds, and a
 * version bump that touched only the builder would leave the sweep clearing
 * nothing.
 */
export const PARKED_DRAFTS_PREFIX = "somic-parked-drafts-v1:";

export function parkedDraftsKey(ownerId: string): string {
  return `${PARKED_DRAFTS_PREFIX}${ownerId}`;
}

function getStorage(kind: "localStorage" | "sessionStorage"): Storage | undefined {
  try {
    return globalThis[kind];
  } catch {
    return undefined;
  }
}

/**
 * A full-quota write is the storage layer's problem, not the caller's.
 *
 * Every persisted store writes through here on each `set`, and zustand's
 * `persist` runs that write inside the React commit that triggered it. An
 * exception therefore escapes to the root ErrorBoundary and takes down the whole
 * app: on production a heavy account crashed on every chat open, because
 * `somic.tasks` alone had grown past the ~4.9 MB per-origin budget.
 *
 * The producers that let it grow are fixed separately — the projection caps
 * `brief` (`worker-engine/src/lib/task-list-preview.ts`) and the task store caps
 * how many tasks it persists. This is the boundary's own contract: a cache entry
 * that does not fit is dropped, and the app keeps its in-memory state and stays
 * up. Browsers reclaim a key's own bytes when replacing it, so once those caps
 * shrink the payload an already-oversized entry is simply overwritten — no
 * eviction step is needed, and adding one would be dead code.
 */
function writeCacheEntry(storage: Storage, name: string, value: string): void {
  try {
    storage.setItem(name, value);
  } catch {
    // Out of room. This cache entry is not persisted this time; nothing else
    // in the app depends on the write having succeeded.
  }
}

function browserStateStorage(kind: "localStorage" | "sessionStorage"): StateStorage {
  return {
    getItem: (name) => getStorage(kind)?.getItem(name) ?? null,
    setItem: (name, value) => {
      const storage = getStorage(kind);
      if (storage) writeCacheEntry(storage, name, value);
    },
    removeItem: (name) => {
      getStorage(kind)?.removeItem(name);
    },
  };
}

export const localStateStorage = browserStateStorage("localStorage");
export const sessionStateStorage = browserStateStorage("sessionStorage");

/**
 * Keys that hold user-scoped data (auth token, their task list, their chat
 * history, per-task state). These MUST be cleared on logout so the next user
 * on a shared machine doesn't inherit the previous user's data.
 */
const USER_DATA_LOCAL_KEYS: readonly string[] = [
  STORAGE_KEYS.authToken,
  STORAGE_KEYS.humanUnsentSession,
  STORAGE_KEYS.cachedUser,
  STORAGE_KEYS.activeTask,
  STORAGE_KEYS.tasks,
  STORAGE_KEYS.sidebarNavigation,
  STORAGE_KEYS.projects,
  STORAGE_KEYS.variationPrefs,
  STORAGE_KEYS.newTaskDraftText,
  STORAGE_KEYS.agentDraftText,
  STORAGE_KEYS.newTaskBackgroundDate,
  STORAGE_KEYS.runtimeSignupOfferLegacy,
  STORAGE_KEYS.lastProjectId,
  STORAGE_KEYS.homeTaskSource,
  STORAGE_KEYS.projectArchivedChats,
  STORAGE_KEYS.projectRailPreferences,
  STORAGE_KEYS.projectRailSectionCollapsed,
  STORAGE_KEYS.recentsRailSectionCollapsed,
  STORAGE_KEYS.myTasksRail,
  STORAGE_KEYS.recentsFilter,
  STORAGE_KEYS.projectsFilter,
  STORAGE_KEYS.projectsViewMode,
  STORAGE_KEYS.filesNavigation,
  STORAGE_KEYS.figmaFramePositions,
  STORAGE_KEYS.previewFilePrefs,
  STORAGE_KEYS.userPreferences,
  STORAGE_KEYS.agentModel,
  STORAGE_KEYS.agentReasoning,
  STORAGE_KEYS.agentImageModel,
  STORAGE_KEYS.skillLikes,
  STORAGE_KEYS.skillInstalled,
  STORAGE_KEYS.inboxReadState,
  STORAGE_KEYS.commentSeenState,
  STORAGE_KEYS.trendsSortBy,
  STORAGE_KEYS.trendsSortByLegacy,
  STORAGE_KEYS.taskPushPromptDismissalsLegacy,
];

const USER_DATA_SESSION_KEYS: readonly string[] = [
  STORAGE_KEYS.chat,
  STORAGE_KEYS.recentsSearch,
  STORAGE_KEYS.docsConversionAttribution,
  STORAGE_KEYS.manualCompactionCooldownDeadline,
  STORAGE_KEYS.previewManifests,
  STORAGE_KEYS.adminProfilePendingAttempts,
  STORAGE_KEYS.adminOperationsAttemptExpected,
];

/**
 * Canvas state is stored per-taskId with keys like `somic-canvas-state-v1:{taskId}`.
 * An exact-match removeItem() would miss them; we sweep every key that starts with
 * the base prefix so no per-task canvas position leaks to the next account.
 */
const USER_DATA_SESSION_PREFIXES: readonly string[] = [
  STORAGE_KEYS.canvasState,
  STORAGE_KEYS.navLastRoute,
  STORAGE_KEYS.talentTrialConfirmation,
];
const USER_DATA_LOCAL_PREFIXES: readonly string[] = [STORAGE_KEYS.projectArchivedChats, STORAGE_KEYS.briefNotes];

/**
 * Keys that hold UI preferences (panel width, editor mode, onboarding hint).
 * These are NOT cleared on logout — they're machine-level preferences the
 * next user on the machine can override for themselves without losing that
 * the panel was resized on this specific browser.
 */
// const UI_PREF_LOCAL_KEYS = [
//   STORAGE_KEYS.chatWidth,
//   STORAGE_KEYS.codeEditorHintSeen,
//   STORAGE_KEYS.editorMode,
// ];

/**
 * Clear user-scoped data from both storages. Use on logout. UI preferences
 * (chatWidth, editorMode, codeEditorHintSeen) survive so they don't reset
 * every time someone logs in and out.
 */
export function clearAllSomicStorage(): void {
  for (const k of USER_DATA_LOCAL_KEYS) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore quota / security errors */
    }
  }
  for (const k of USER_DATA_SESSION_KEYS) {
    try {
      sessionStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  }
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (USER_DATA_LOCAL_PREFIXES.some((prefix) => key === prefix || key.startsWith(`${prefix}:`))) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
  // Sweep every prefixed key (canvas state is keyed per-taskId).
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key) continue;
      if (USER_DATA_SESSION_PREFIXES.some((prefix) => key === prefix || key.startsWith(`${prefix}:`))) {
        toRemove.push(key);
      }
    }
    for (const key of toRemove) sessionStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** Account deletion removes every Studio-owned browser value, including
 * machine preferences and guest/return state intentionally retained by logout. */
export function clearAllStudioStorageAfterAccountDeletion(): void {
  const registered = new Set(Object.values(STORAGE_KEYS));
  const prefixes = [
    "somic.dashboard.scroll.",
    "somic.sidebar.open",
    "somic.factory.",
    "somic-",
    `${STORAGE_KEYS.talentTrialPurchase}:`,
    `${STORAGE_KEYS.talentTrialConfirmation}:`,
  ];
  for (const storage of [getStorage("localStorage"), getStorage("sessionStorage")]) {
    if (!storage) continue;
    try {
      const keys: string[] = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (
          key &&
          (registered.has(key as (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS]) ||
            prefixes.some((p) => key.startsWith(p)))
        ) {
          keys.push(key);
        }
      }
      for (const key of keys) storage.removeItem(key);
    } catch {
      /* storage can be unavailable in privacy mode */
    }
  }
  if (typeof document !== "undefined") document.cookie = "sidebar_state=; Path=/; Max-Age=0; SameSite=Lax";
}
