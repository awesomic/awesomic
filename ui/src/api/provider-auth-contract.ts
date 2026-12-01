export const PROVIDER_AUTH_SOURCES = {
  userSubscription: "user_subscription",
  customProxy: "custom_proxy",
  studio: "studio",
} as const;

export const PROVIDER_AUTH_SOURCE_VALUES = [
  PROVIDER_AUTH_SOURCES.userSubscription,
  PROVIDER_AUTH_SOURCES.customProxy,
  PROVIDER_AUTH_SOURCES.studio,
] as const;

export type ProviderAuthSource = (typeof PROVIDER_AUTH_SOURCE_VALUES)[number];

export const PROVIDER_AUTH_LIFECYCLE_EVENTS = {
  threadRecovered: "session.thread_recovered",
} as const;

export const PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES = [PROVIDER_AUTH_LIFECYCLE_EVENTS.threadRecovered] as const;

export type ProviderAuthLifecycleEvent = (typeof PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES)[number];

/**
 * Lifecycle events no producer writes any more, but which are already durable in
 * `agent_messages.content` rows. The transcript is append-only: retiring a feature
 * removes the writer, never the rows it wrote. A reader that only accepts the live
 * list rejects real history — that is how `session.workspace_reset_security_cleanup`
 * (retired by 55cee4cd05) started dropping SSE events and permanently breaking
 * "rewind to this message" on any chat containing one.
 *
 * Add here, never delete. Removing an entry is a data-compatibility break.
 */
export const RETIRED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES = ["session.workspace_reset_security_cleanup"] as const;

/** Every lifecycle event that can appear in a persisted transcript row. Readers use this; producers use the live list. */
export const PERSISTED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES = [
  ...PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES,
  ...RETIRED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES,
] as const;

export type PersistedProviderAuthLifecycleEvent = (typeof PERSISTED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES)[number];
