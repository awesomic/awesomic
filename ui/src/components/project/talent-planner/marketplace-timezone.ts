import { fetchTalentProfile, updateTalentProfile } from "@/api/marketplace-settings";
import { useAuthStore } from "@/stores/auth-store";

/**
 * Matching ranks talents by the client's timezone, and a Marketplace account Studio provisioned has
 * none, so it reads as Europe/London (#5165). Gives the Marketplace the browser's zone only when the
 * account has none: never over a zone the client set. `stillSameAccount` is asked between the read
 * and the save, so a read made for one account never writes to the next one signed in. Silent: a
 * refused or failed save leaves matching as it was.
 */
export async function shareBrowserTimezone(
  timezone: string | undefined,
  stillSameAccount: () => boolean,
): Promise<void> {
  try {
    if (!timezone) return;
    const profile = await fetchTalentProfile();
    if (!stillSameAccount()) return;
    if (profile && profile.timezone === null) await updateTalentProfile({ timezone });
  } catch {
    // Best effort: the Planner works the same without it.
  }
}

let shared: { accessGeneration: number; done: Promise<void> } | null = null;

/** Once per signed-in account per page load, from the Planner. */
export function shareBrowserTimezoneOnce(): Promise<void> {
  const { accessGeneration } = useAuthStore.getState();
  if (shared?.accessGeneration !== accessGeneration) {
    shared = {
      accessGeneration,
      done: shareBrowserTimezone(
        Intl.DateTimeFormat().resolvedOptions().timeZone,
        () => useAuthStore.getState().accessGeneration === accessGeneration,
      ),
    };
  }
  return shared.done;
}
