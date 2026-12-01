import { useEffect, useRef } from "react";
import { getDesktopNativeNotificationAvailability } from "../../lib/desktop-native-notifications";
import { isDesktopApp } from "../../lib/desktop-shell";
import {
  nativeMessaging,
  ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT,
  permitted,
  reconcileNativePushToken,
  reconcileNativePushTokenValue,
  tokenFromPayload,
} from "../../lib/native-push";
import { pushDeviceOwner } from "../../lib/push-device-owner";
import {
  getPushAvailability,
  reconcilePushSubscription,
  shouldReconcilePushSubscription,
} from "../../lib/push-subscription";
import { isNativeShell } from "../../lib/runtime-platform";
import { useAuthStore } from "../../stores/auth-store";
import { pushPreferenceForUser, useUserPreferencesStore } from "../../stores/user-preferences-store";
import { rememberTaskPushPromptAnswer } from "./task-push-prompt-dismissal";

/** Auth-generation scoped reconciliation. It is deliberately non-prompting. */
export function PushSubscriptionLifecycle() {
  const user = useAuthStore((state) => state.user);
  const accessGeneration = useAuthStore((state) => state.accessGeneration);
  const isImpersonating = useAuthStore((state) => state.isImpersonating);
  const preference = useUserPreferencesStore((state) => pushPreferenceForUser(state.pushPreferencesByUserId, user?.id));
  const reconciledGeneration = useRef<number | null>(null);
  const nativeState = useRef({
    accessGeneration,
    hidePreview: preference.hidePreview,
    optedIn: preference.optedIn,
    userId: user?.id,
  });
  nativeState.current = {
    accessGeneration,
    hidePreview: preference.hidePreview,
    optedIn: preference.optedIn,
    userId: user?.id,
  };

  useEffect(() => {
    if (isNativeShell() || isDesktopApp()) return;
    const ownerUserId = preference.optedIn ? (user?.id ?? null) : null;
    if (!shouldReconcilePushSubscription(user?.id, ownerUserId, accessGeneration, reconciledGeneration.current)) return;
    reconciledGeneration.current = accessGeneration;
    void reconcilePushSubscription(preference.hidePreview).catch(() => {
      // Reconciliation is best effort. Settings retains an honest retry affordance.
    });
  }, [accessGeneration, preference, user]);

  useEffect(() => {
    // Sign-out, an expired session or an account switch wipes the local opt-in,
    // but the device keeps what this same person turned on, and how private they
    // wanted it. Give it back without asking: their hide-preview choice first, then
    // whatever the device still holds — the browser's surviving subscription
    // (rebound to this session before the opt-in is claimed), the phone's live
    // OneSignal subscription (read without granting consent; their earlier click
    // gave it), or the desktop app's granted OS permission. A device that lost it
    // gets one Reconnect from the task prompt. Turning notifications off forgets the
    // owner, an account that never owned this device is asked fresh, and an admin
    // viewing as someone else never moves their device.
    const owner = pushDeviceOwner();
    if (!user || preference.optedIn || isImpersonating || owner?.userId !== user.id) return;
    const identity = { userId: user.id, accessGeneration };
    const preferences = useUserPreferencesStore.getState();
    if (pushPreferenceForUser(preferences.pushPreferencesByUserId, identity.userId).hidePreview !== owner.hidePreview)
      preferences.setPushHidePreview(identity.userId, owner.hidePreview);
    let active = true;
    const isCurrent = () => {
      const auth = useAuthStore.getState();
      return active && auth.user?.id === identity.userId && auth.accessGeneration === identity.accessGeneration;
    };
    const adopt = () => {
      useUserPreferencesStore.getState().claimPushSubscriptionForUser(identity.userId);
      rememberTaskPushPromptAnswer(identity.userId);
    };
    if (isNativeShell()) {
      const plugin = nativeMessaging();
      if (!plugin) return;
      void (async () => {
        if (!permitted(await plugin.checkPermissions()) || !tokenFromPayload(await plugin.getToken())) return;
        // The native reconcile effect then grants consent and binds this token for this identity.
        if (isCurrent()) adopt();
      })().catch(() => {
        // Adoption is best effort: if it cannot finish, the task prompt offers Reconnect.
      });
      return () => {
        active = false;
      };
    }
    if (isDesktopApp()) {
      if (getDesktopNativeNotificationAvailability(false) === "available" && Notification.permission === "granted")
        adopt();
      return;
    }
    void (async () => {
      if ((await getPushAvailability()) !== "subscribed" || !isCurrent()) return;
      await reconcilePushSubscription(owner.hidePreview);
      if (!isCurrent()) return;
      // This generation is already bound; the reconcile effect need not post it again.
      reconciledGeneration.current = identity.accessGeneration;
      adopt();
    })().catch(() => {
      // Adoption is best effort: if it cannot finish, the task prompt offers Reconnect.
    });
    return () => {
      active = false;
    };
  }, [accessGeneration, isImpersonating, preference.optedIn, user]);

  useEffect(() => {
    if (!isNativeShell()) return;
    const ownerUserId = preference.optedIn ? (user?.id ?? null) : null;
    if (!shouldReconcilePushSubscription(user?.id, ownerUserId, accessGeneration, reconciledGeneration.current)) return;
    reconciledGeneration.current = accessGeneration;
    const plugin = nativeMessaging();
    if (!plugin) return;
    let active = true;
    const identity = user?.id ? { userId: user.id, accessGeneration } : null;
    const isCurrentIdentity = () => {
      const auth = useAuthStore.getState();
      return Boolean(
        identity && auth.user?.id === identity.userId && auth.accessGeneration === identity.accessGeneration,
      );
    };
    if (!identity) return;
    void (async () => {
      await plugin.grantConsent();
      if (permitted(await plugin.checkPermissions()) && active && isCurrentIdentity()) {
        await reconcileNativePushToken(
          identity,
          plugin,
          nativeState.current.hidePreview,
          () => active && isCurrentIdentity(),
        );
      }
    })().catch(() => {});
    return () => {
      active = false;
    };
  }, [accessGeneration, preference.optedIn, user?.id]);

  useEffect(() => {
    if (!isNativeShell()) return;
    const plugin = nativeMessaging();
    if (!plugin) return;
    let active = true;
    const identity = user?.id ? { userId: user.id, accessGeneration } : null;
    const isCurrentIdentity = () => {
      const auth = useAuthStore.getState();
      return Boolean(
        identity && auth.user?.id === identity.userId && auth.accessGeneration === identity.accessGeneration,
      );
    };
    if (!identity) return;
    let tokenHandle: { remove: () => Promise<void> | void } | null = null;
    const removeHandle = (handle: { remove: () => Promise<void> | void }) =>
      void Promise.resolve()
        .then(() => handle.remove())
        .catch(() => {});
    let listenerResult: Promise<{ remove: () => Promise<void> | void }> | { remove: () => Promise<void> | void };
    try {
      listenerResult = plugin.addListener(ONE_SIGNAL_PUSH_SUBSCRIPTION_CHANGED_EVENT, (payload) => {
        const token = tokenFromPayload(payload);
        const current = nativeState.current;
        if (
          active &&
          token &&
          current.optedIn &&
          isCurrentIdentity() &&
          current.accessGeneration === identity?.accessGeneration &&
          current.userId === identity?.userId
        ) {
          void reconcileNativePushTokenValue(
            identity,
            token,
            current.hidePreview,
            () => active && isCurrentIdentity(),
          ).catch(() => {});
        }
      });
    } catch {
      return;
    }
    void Promise.resolve(listenerResult)
      .then((resolvedHandle) => {
        if (!active) return removeHandle(resolvedHandle);
        tokenHandle = resolvedHandle;
      })
      .catch(() => {});
    return () => {
      active = false;
      if (tokenHandle) removeHandle(tokenHandle);
    };
  }, [accessGeneration, user?.id]);

  return null;
}
