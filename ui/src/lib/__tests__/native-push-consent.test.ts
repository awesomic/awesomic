import { beforeEach, describe, expect, test } from "bun:test";
import { useUserPreferencesStore } from "../../stores/user-preferences-store";
import { getNativePushAvailability } from "../native-push";
import { persistedNativePushOptIn } from "../native-push-consent";

describe("native push consent", () => {
  beforeEach(() => {
    useUserPreferencesStore.setState({ pushPreferencesByUserId: {} });
  });

  test("does not read a token for pre-granted permission before Studio opt-in", async () => {
    let tokenReads = 0;
    let consentGrants = 0;
    const plugin = {
      checkPermissions: async () => ({ receive: "granted" }),
      grantConsent: async () => {
        consentGrants += 1;
      },
      getToken: async () => {
        tokenReads += 1;
        return { token: "token-a" };
      },
    } as never;

    await expect(getNativePushAvailability(false, plugin)).resolves.toBe("available");
    expect(tokenReads).toBe(0);
    expect(consentGrants).toBe(0);
    await expect(getNativePushAvailability(true, plugin)).resolves.toBe("subscribed");
    expect(tokenReads).toBe(1);
    expect(consentGrants).toBe(1);
  });

  test("reads the current persisted user's consent after a state mutation", () => {
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: true } },
    });
    expect(persistedNativePushOptIn("user-a")).toBe(true);

    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-a": { hidePreview: false, optedIn: false } },
    });
    expect(persistedNativePushOptIn("user-a")).toBe(false);
  });
});
