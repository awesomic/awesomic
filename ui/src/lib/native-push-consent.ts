import { pushPreferenceForUser, useUserPreferencesStore } from "../stores/user-preferences-store";

/** Read the current persisted Studio opt-in at the native token boundary. */
export function persistedNativePushOptIn(userId: string | undefined): boolean {
  return pushPreferenceForUser(useUserPreferencesStore.getState().pushPreferencesByUserId, userId).optedIn;
}
