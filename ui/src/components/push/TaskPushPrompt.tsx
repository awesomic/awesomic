import { Bell, Check, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskNotificationFollowingController } from "../../hooks/use-task-notification-following";
import {
  enableDesktopNativeNotifications,
  getDesktopNativeNotificationAvailability,
  taskNotificationPlatform,
} from "../../lib/desktop-native-notifications";
import { isDesktopApp } from "../../lib/desktop-shell";
import {
  enableNativePushIdentity,
  getNativePushAvailability,
  nativeMessaging,
  parseNativePermission,
  permitted,
  reconcileNativePushTokenForExplicitEnable,
  runNativePushEnableAttempt,
} from "../../lib/native-push";
import { forgetPushDeviceOwner, pushDeviceOwner } from "../../lib/push-device-owner";
import { getPushAvailability, type PushAvailability, subscribeToPush } from "../../lib/push-subscription";
import { isNativeShell } from "../../lib/runtime-platform";
import { useAuthStore } from "../../stores/auth-store";
import { pushPreferenceForUser, useUserPreferencesStore } from "../../stores/user-preferences-store";
import { Button } from "../ui";
import { hasAnsweredTaskPushPrompt, rememberTaskPushPromptAnswer } from "./task-push-prompt-dismissal";

const TASK_RUN_PROMPT_DELAY_MS = 60_000;

export function shouldShowPushPrompt(running: boolean, permission: NotificationPermission | "unsupported"): boolean {
  return running && permission !== "denied" && permission !== "unsupported";
}

export function shouldShowCompletedAwayPrompt(
  wasAwayDuringRun: boolean,
  running: boolean,
  permission: NotificationPermission | "unsupported",
): boolean {
  return wasAwayDuringRun && !running && permission !== "denied" && permission !== "unsupported";
}

export function consumeCompletedAwayPrompt(
  wasAwayDuringRun: boolean,
  running: boolean,
  permission: NotificationPermission | "unsupported",
): { show: boolean; wasAwayDuringRun: boolean } {
  return shouldShowCompletedAwayPrompt(wasAwayDuringRun, running, permission)
    ? { show: true, wasAwayDuringRun: false }
    : { show: false, wasAwayDuringRun };
}

export async function enablePushForCurrentUser(
  userId: string,
  hidePreview: boolean,
  subscribe: (hidePreview: boolean) => Promise<void>,
  claim: (userId: string) => void,
): Promise<void> {
  await subscribe(hidePreview);
  claim(userId);
}

/** First-time ask once per person, or Reconnect for the person whose notifications this device lost. */
function mayAskTaskPushPrompt(userId: string): boolean {
  return !hasAnsweredTaskPushPrompt(userId) || pushDeviceOwner()?.userId === userId;
}

/** A product nudge only. Native permission remains exclusively inside its click handler. */
export function TaskPushPrompt({
  running,
  controller,
}: {
  running: boolean;
  controller: TaskNotificationFollowingController;
}) {
  const currentUser = useAuthStore((state) => state.user);
  const accessGeneration = useAuthStore((state) => state.accessGeneration);
  const preference = useUserPreferencesStore((state) =>
    pushPreferenceForUser(state.pushPreferencesByUserId, currentUser?.id),
  );
  const claimPushSubscriptionForUser = useUserPreferencesStore((state) => state.claimPushSubscriptionForUser);
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [availability, setAvailability] = useState<PushAvailability>("unavailable");
  const availabilityOperation = useRef(0);
  const ctaAbort = useRef<AbortController | null>(null);
  const ownsOptimisticFollow = useRef(false);
  const wasAwayDuringRun = useRef(false);
  const wasRunning = useRef(running);
  const latestRunning = useRef(running);
  latestRunning.current = running;
  const userId = currentUser?.id;
  const reveal = useCallback(() => {
    if (userId && mayAskTaskPushPrompt(userId)) setShow(true);
  }, [userId]);
  const dismiss = () => {
    wasAwayDuringRun.current = false;
    if (userId) rememberTaskPushPromptAnswer(userId);
    // Declining Reconnect means "keep them off": the device stops offering them back.
    if (userId && pushDeviceOwner()?.userId === userId) forgetPushDeviceOwner();
    setShow(false);
  };
  const promptIdentity = `${currentUser?.id ?? "anonymous"}:${accessGeneration}:${controller.taskId}`;
  const platform = taskNotificationPlatform(isNativeShell(), isDesktopApp());
  const native = platform === "native";
  const permission =
    platform === "native"
      ? availability === "available"
        ? "granted"
        : "unsupported"
      : availability === "denied"
        ? "denied"
        : availability === "available" || availability === "subscribed"
          ? platform === "desktop"
            ? "granted"
            : Notification.permission
          : "unsupported";
  const isDenied = permission === "denied";
  // This person had notifications on here before signed-in state was wiped. The
  // device is normally given back silently (PushSubscriptionLifecycle), which
  // hides this bar; if that could not finish they get Reconnect, never a first-time ask.
  const allowed =
    Boolean(userId) &&
    pushDeviceOwner()?.userId === userId &&
    (availability === "available" || availability === "subscribed");

  useEffect(() => {
    void promptIdentity;
    availabilityOperation.current += 1;
    ctaAbort.current?.abort();
    ctaAbort.current = null;
    ownsOptimisticFollow.current = false;
    wasAwayDuringRun.current = false;
    wasRunning.current = latestRunning.current;
    setShow(false);
    setError(null);
    setAvailability("unavailable");
  }, [promptIdentity]);

  useEffect(() => {
    if (!controller.following) return;
    if (ownsOptimisticFollow.current && controller.busy) return;
    ctaAbort.current?.abort();
    ctaAbort.current = null;
    setShow(false);
    setError(null);
  }, [controller.busy, controller.following]);

  useEffect(
    () => () => {
      ctaAbort.current?.abort();
    },
    [],
  );

  useEffect(() => {
    // Ask once per user on this device: a device already opted in, or a user who
    // answered here before, never reaches the availability read or the nudge —
    // unless their own notifications here were lost and Reconnect is due.
    if (!currentUser || preference.optedIn || !mayAskTaskPushPrompt(currentUser.id)) return;
    const identity = { userId: currentUser.id, accessGeneration };
    const operationId = ++availabilityOperation.current;
    const isCurrent = () => {
      const auth = useAuthStore.getState();
      return (
        availabilityOperation.current === operationId &&
        auth.user?.id === identity.userId &&
        auth.accessGeneration === identity.accessGeneration
      );
    };
    // The nudge only needs permission readiness. Token readiness belongs to the
    // explicit CTA, where a delayed OneSignal subscription event can participate in the race.
    // The browser read includes the server push config, so a disabled sender never nudges.
    const read = native
      ? getNativePushAvailability(false)
      : platform === "desktop"
        ? Promise.resolve(getDesktopNativeNotificationAvailability(false))
        : getPushAvailability();
    void read.then((next) => {
      if (isCurrent()) setAvailability(next);
    });
    return () => {
      if (availabilityOperation.current === operationId) availabilityOperation.current += 1;
    };
  }, [accessGeneration, currentUser, native, platform, preference.optedIn]);

  useEffect(() => {
    if (!shouldShowPushPrompt(running, permission)) return;
    const timer = window.setTimeout(reveal, TASK_RUN_PROMPT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [permission, running, reveal]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden && running) wasAwayDuringRun.current = true;
      if (!document.hidden) {
        const completedAway = consumeCompletedAwayPrompt(wasAwayDuringRun.current, running, permission);
        wasAwayDuringRun.current = completedAway.wasAwayDuringRun;
        if (completedAway.show) reveal();
      }
    };
    const onBlur = () => {
      if (shouldShowPushPrompt(running, permission)) reveal();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("blur", onBlur);
    };
  }, [permission, running, reveal]);

  useEffect(() => {
    if (wasRunning.current && !running && document.hidden) wasAwayDuringRun.current = true;
    wasRunning.current = running;
  }, [running]);

  // An opted-in device never shows the nudge, except to keep a failed follow save visible and retryable.
  if (!show || controller.following || (preference.optedIn && !error) || isDenied || permission === "unsupported")
    return null;
  const settingLabel = native ? "phone/app" : platform === "desktop" ? "desktop app" : "browser";
  return (
    <aside
      className="mx-3 mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-muted/30 px-3 py-1.5 phone:gap-2 phone:gap-y-5.5 phone:pt-2.5 phone:pb-3 phone:pr-1 phone:pl-3"
      aria-label="Task notification prompt"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 phone:basis-[calc(100%-2.75rem)] phone:order-1">
        <Bell className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <p
          className="min-w-0 truncate text-sm font-medium text-foreground phone:tracking-tight"
          title={`You can change this ${settingLabel} setting any time in Agent Settings.`}
        >
          {allowed ? "Notifications on this device were disconnected" : "Get a notification when this task updates"}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1 phone:contents">
        <Button
          size="default"
          className="phone:order-3 phone:h-11! phone:flex-1 phone:gap-2! phone:text-sm!"
          disabled={controller.busy}
          onClick={() => {
            setError(null);
            if (!currentUser) {
              setError("Your session changed. Please try again.");
              return;
            }
            const identity = { userId: currentUser.id, accessGeneration };
            const actionAbort = new AbortController();
            ctaAbort.current?.abort();
            ctaAbort.current = actionAbort;
            ownsOptimisticFollow.current = true;
            const isCurrentIdentity = () => {
              const auth = useAuthStore.getState();
              return (
                ctaAbort.current === actionAbort &&
                !actionAbort.signal.aborted &&
                auth.user?.id === identity.userId &&
                auth.accessGeneration === identity.accessGeneration
              );
            };
            void controller
              .mutate(true, {
                isCurrent: isCurrentIdentity,
                prepare: async (mutationSignal) => {
                  const abortAction = () => actionAbort.abort();
                  if (mutationSignal.aborted) abortAction();
                  else mutationSignal.addEventListener("abort", abortAction, { once: true });
                  try {
                    await enablePushForCurrentUser(
                      currentUser.id,
                      preference.hidePreview,
                      native
                        ? (hidePreview) =>
                            runNativePushEnableAttempt(identity, async () => {
                              const plugin = nativeMessaging();
                              if (!plugin) throw new Error("Native notifications are unavailable in this app version.");
                              await plugin.grantConsent();
                              if (!isCurrentIdentity())
                                throw new DOMException("Notification enable was cancelled.", "AbortError");
                              const status = parseNativePermission(await plugin.checkPermissions());
                              if (!isCurrentIdentity())
                                throw new DOMException("Notification enable was cancelled.", "AbortError");
                              const granted =
                                status?.receive === "granted"
                                  ? true
                                  : status?.receive === "prompt"
                                    ? permitted(parseNativePermission(await plugin.requestPermissions()))
                                    : false;
                              if (!isCurrentIdentity())
                                throw new DOMException("Notification enable was cancelled.", "AbortError");
                              if (!granted) {
                                throw new Error(
                                  "Notification permission is denied. Open phone settings to allow notifications.",
                                );
                              }
                              await plugin.optIn();
                              if (!isCurrentIdentity())
                                throw new DOMException("Notification enable was cancelled.", "AbortError");
                              await enableNativePushIdentity(identity);
                              if (
                                !(await reconcileNativePushTokenForExplicitEnable(
                                  identity,
                                  plugin,
                                  hidePreview,
                                  isCurrentIdentity,
                                  actionAbort.signal,
                                ))
                              )
                                throw new Error("Native token is unavailable.");
                            })
                        : platform === "desktop"
                          ? async () => enableDesktopNativeNotifications()
                          : subscribeToPush,
                      (userId) => {
                        if (isCurrentIdentity()) claimPushSubscriptionForUser(userId);
                      },
                    );
                  } finally {
                    mutationSignal.removeEventListener("abort", abortAction);
                  }
                },
              })
              .then((result) => {
                if (result.applied && isCurrentIdentity()) {
                  rememberTaskPushPromptAnswer(identity.userId);
                  setShow(false);
                }
              })
              .catch((reason: unknown) => {
                if (isCurrentIdentity())
                  setError(reason instanceof Error ? reason.message : "Notifications could not be enabled.");
              })
              .finally(() => {
                if (ctaAbort.current === actionAbort) ctaAbort.current = null;
                ownsOptimisticFollow.current = false;
              });
          }}
        >
          {controller.busy ? null : <Check data-icon="inline-start" aria-hidden />}
          {controller.busy ? (allowed ? "Reconnecting…" : "Enabling…") : allowed ? "Reconnect" : "Enable notifications"}
        </Button>
        <Button
          size="default"
          variant="outline"
          className="phone:order-4 phone:mr-2 phone:h-11! phone:px-4! phone:text-sm!"
          disabled={controller.busy}
          onClick={dismiss}
        >
          Not now
        </Button>
        <Button
          size="icon"
          variant="ghost"
          className="phone:order-2 phone:-my-3 phone:-ml-2 phone:size-11!"
          aria-label="Dismiss"
          disabled={controller.busy}
          onClick={dismiss}
        >
          <X className="size-4" />
        </Button>
      </div>
      {error ? (
        <p role="alert" className="basis-full text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </aside>
  );
}
