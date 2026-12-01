import { Bell, Bot, Clapperboard, EyeOff, ImageIcon, Mic, Volume2 } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ChatNotificationSettings } from "@/components/chat-notify/ChatNotificationSettings";
import { ConnectAgentsSection } from "@/components/settings/ConnectAgentsSection";
import { ImageModelOption } from "@/components/settings/ImageModelOption";
import { ModelAvailabilitySection } from "@/components/settings/ModelAvailabilitySection";
import { ProviderSubscriptionsSection } from "@/components/settings/ProviderSubscriptionsSection";
import { SettingsBackButton } from "@/components/settings/SettingsBackButton";
import { SettingsSectionHeading } from "@/components/settings/SettingsSectionHeading";
import { VideoModelOption } from "@/components/settings/VideoModelOption";
import { AgentModelSelector } from "@/components/task-settings/AgentModelSelector";
import { Alert, AlertDescription, Badge, Button, RadioGroup, Separator, Switch } from "@/components/ui";
import { useTeamMediaAllowlist } from "@/hooks/use-team-media-allowlist";
import { playCompletionChime } from "@/lib/completion-sound";
import {
  closeDesktopTaskNotifications,
  enableDesktopNativeNotifications,
  getDesktopNativeNotificationAvailability,
  taskNotificationPlatform,
} from "@/lib/desktop-native-notifications";
import { isDesktopApp } from "@/lib/desktop-shell";
import { IMAGE_MODEL_OPTIONS } from "@/lib/image-models";
import {
  disableNativePush,
  enableNativePushIdentity,
  getNativePushAvailability,
  NATIVE_PUSH_REGISTRATION_RETRY_MESSAGE,
  NativePushRegistrationError,
  nativeMessaging,
  permitted,
  reconcileNativePushToken,
  reconcileNativePushTokenForExplicitEnable,
  runNativePushEnableAttempt,
} from "@/lib/native-push";
import { persistedNativePushOptIn } from "@/lib/native-push-consent";
import {
  getPushAvailability,
  type PushAvailability,
  reconcilePushSubscription,
  subscribeToPush,
  unsubscribeFromPush,
} from "@/lib/push-subscription";
import { canOpenIOSSettings, isNativeShell, openIOSSettings } from "@/lib/runtime-platform";
import { isMediaModelAllowedByTeam } from "@/lib/team-media-allowlist";
import { VIDEO_MODEL_OPTIONS } from "@/lib/video-models";
import { useAuthStore } from "@/stores/auth-store";
import { pushPreferenceForUser, useUserPreferencesStore } from "@/stores/user-preferences-store";

/** Shown on a saved model the owner has since forbidden; it stays listed but not pickable. */
const TEAM_BLOCKED_REASON = "Not allowed by your team";

export function AgentSettingsPage() {
  const defaultModel = useUserPreferencesStore((s) => s.favoriteAgentModel);
  const reasoning = useUserPreferencesStore((s) => s.agentReasoningEffort);
  const imageModel = useUserPreferencesStore((s) => s.defaultImageModel);
  const videoModel = useUserPreferencesStore((s) => s.defaultVideoModel);
  const soundEnabled = useUserPreferencesStore((s) => s.soundEnabled);
  const setDefaultModel = useUserPreferencesStore((s) => s.setFavoriteAgentModel);
  const setReasoning = useUserPreferencesStore((s) => s.setAgentReasoningEffort);
  const setImageModel = useUserPreferencesStore((s) => s.setDefaultImageModel);
  const setVideoModel = useUserPreferencesStore((s) => s.setDefaultVideoModel);
  const setSoundEnabled = useUserPreferencesStore((s) => s.setSoundEnabled);
  const currentUser = useAuthStore((s) => s.user);
  const accessGeneration = useAuthStore((s) => s.accessGeneration);
  const userId = currentUser?.id;
  const preference = useUserPreferencesStore((s) => pushPreferenceForUser(s.pushPreferencesByUserId, currentUser?.id));
  const hidePreview = preference.hidePreview;
  const setHidePreview = useUserPreferencesStore((s) => s.setPushHidePreview);
  const claimPushSubscriptionForUser = useUserPreferencesStore((s) => s.claimPushSubscriptionForUser);
  const clearPushSubscriptionRuntime = useUserPreferencesStore((s) => s.clearPushSubscriptionRuntime);
  const [pushAvailability, setPushAvailability] = useState<PushAvailability>("unavailable");
  const [pushError, setPushError] = useState<string | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [nativeRegistrationRetry, setNativeRegistrationRetry] = useState(false);
  const [awaitingNativePermissionRecovery, setAwaitingNativePermissionRecovery] = useState(false);
  const pushMutation = useRef(0);
  const pushMutationAbort = useRef<AbortController | null>(null);
  const pushAvailabilityRequest = useRef(0);
  const platform = taskNotificationPlatform(isNativeShell(), isDesktopApp());
  const native = platform === "native";
  const desktop = platform === "desktop";
  const pushIdentity = `${userId ?? "anonymous"}:${accessGeneration}:${platform}`;
  const imageGroupId = useId();
  const videoGroupId = useId();

  // These pick the person's DEFAULT media models, so offering one the team
  // forbids would save a preference every generation then refuses. The
  // currently-saved model stays listed even when newly forbidden: removing the
  // selected row would silently show a different model as chosen.
  const teamImageAllowlist = useTeamMediaAllowlist("image");
  const teamVideoAllowlist = useTeamMediaAllowlist("video");
  const imageModelOptions = IMAGE_MODEL_OPTIONS.filter(
    (option) => option.id === imageModel || isMediaModelAllowedByTeam(teamImageAllowlist, option.id),
  );
  const videoModelOptions = VIDEO_MODEL_OPTIONS.filter(
    (option) => option.id === videoModel || isMediaModelAllowedByTeam(teamVideoAllowlist, option.id),
  );

  useEffect(() => {
    void pushIdentity;
    pushMutation.current += 1;
    pushMutationAbort.current?.abort();
    pushMutationAbort.current = null;
    pushAvailabilityRequest.current += 1;
    setPushBusy(false);
    setPushError(null);
    setNativeRegistrationRetry(false);
    setPushAvailability("unavailable");
    setAwaitingNativePermissionRecovery(false);
  }, [pushIdentity]);

  useEffect(
    () => () => {
      pushMutationAbort.current?.abort();
    },
    [],
  );

  const refreshPushAvailability = useCallback(async () => {
    const identity = userId ? { userId, accessGeneration } : null;
    const requestId = ++pushAvailabilityRequest.current;
    const isCurrent = () => {
      const auth = useAuthStore.getState();
      return (
        pushAvailabilityRequest.current === requestId &&
        (identity
          ? auth.user?.id === identity.userId && auth.accessGeneration === identity.accessGeneration
          : !auth.user && auth.accessGeneration === accessGeneration)
      );
    };
    try {
      const availability = await (native
        ? getNativePushAvailability(preference.optedIn)
        : desktop
          ? Promise.resolve(getDesktopNativeNotificationAvailability(preference.optedIn))
          : getPushAvailability());
      if (isCurrent()) setPushAvailability(availability);
    } catch {
      if (isCurrent()) setPushAvailability("unavailable");
    }
  }, [accessGeneration, desktop, native, preference.optedIn, userId]);
  useEffect(() => {
    void refreshPushAvailability();
  }, [refreshPushAvailability]);

  useEffect(() => {
    if (!native || !awaitingNativePermissionRecovery) return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      void refreshPushAvailability().finally(() => setAwaitingNativePermissionRecovery(false));
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [native, awaitingNativePermissionRecovery, refreshPushAvailability]);

  const setPushEnabled = async (enabled: boolean) => {
    const identity = currentUser ? { userId: currentUser.id, accessGeneration } : null;
    const operationId = ++pushMutation.current;
    pushMutationAbort.current?.abort();
    pushMutationAbort.current = null;
    setPushBusy(true);
    setPushError(null);
    setNativeRegistrationRetry(false);
    if (!identity) {
      setPushError("Your session changed. Please try again.");
      setPushBusy(false);
      return;
    }
    const operationAbort = new AbortController();
    pushMutationAbort.current = operationAbort;
    const isCurrentIdentity = () => {
      const auth = useAuthStore.getState();
      return (
        !operationAbort.signal.aborted &&
        pushMutation.current === operationId &&
        auth.user?.id === identity.userId &&
        auth.accessGeneration === identity.accessGeneration
      );
    };
    try {
      if (enabled) {
        if (desktop) {
          await enableDesktopNativeNotifications();
        } else if (native) {
          await runNativePushEnableAttempt(identity, async () => {
            const plugin = nativeMessaging();
            if (!plugin) throw new Error("Native notifications are unavailable in this app version.");
            await plugin.grantConsent();
            if (!isCurrentIdentity()) return;
            const current = await plugin.checkPermissions();
            if (!isCurrentIdentity()) return;
            const permission = permitted(current)
              ? current
              : current && typeof current === "object" && (current as { receive?: unknown }).receive === "prompt"
                ? await plugin.requestPermissions()
                : null;
            if (!isCurrentIdentity()) return;
            if (!permitted(permission)) {
              setPushAvailability("denied");
              throw new Error("Notification permission is denied. Open phone settings to allow notifications.");
            }
            await plugin.optIn();
            if (!isCurrentIdentity()) return;
            await enableNativePushIdentity(identity);
            if (
              !(await reconcileNativePushTokenForExplicitEnable(
                identity,
                plugin,
                hidePreview,
                isCurrentIdentity,
                operationAbort.signal,
              ))
            ) {
              if (!isCurrentIdentity()) return;
              throw new Error("Native token is unavailable.");
            }
          });
        } else {
          await subscribeToPush(hidePreview);
        }
        if (!isCurrentIdentity()) return;
        claimPushSubscriptionForUser(identity.userId);
      } else {
        if (desktop) {
          closeDesktopTaskNotifications();
        } else if (native) {
          const plugin = nativeMessaging();
          if (!plugin) throw new Error("Native notifications are unavailable in this app version.");
          const result = await disableNativePush(identity, plugin, isCurrentIdentity);
          if (!isCurrentIdentity()) return;
          if (!result.tokenDeleted)
            setPushError("Notifications were disabled, but this device token could not be deleted.");
        } else {
          const result = await unsubscribeFromPush();
          if (!result.serverDeleted || !result.browserUnsubscribed)
            throw new Error("Notifications could not be fully disabled. Please try again.");
        }
        if (!isCurrentIdentity()) return;
        clearPushSubscriptionRuntime();
      }
      const persistedOptIn = persistedNativePushOptIn(identity?.userId);
      await (native
        ? getNativePushAvailability(persistedOptIn)
        : desktop
          ? Promise.resolve(getDesktopNativeNotificationAvailability(persistedOptIn))
          : getPushAvailability()
      ).then((availability) => {
        if (isCurrentIdentity()) setPushAvailability(availability);
      });
    } catch (error) {
      if (isCurrentIdentity()) {
        const nativeRegistrationFailed = native && enabled && error instanceof NativePushRegistrationError;
        setNativeRegistrationRetry(nativeRegistrationFailed);
        setPushError(
          nativeRegistrationFailed
            ? NATIVE_PUSH_REGISTRATION_RETRY_MESSAGE
            : error instanceof Error
              ? error.message
              : "Notifications could not be updated. Please try again.",
        );
        void (
          native
            ? getNativePushAvailability(preference.optedIn)
            : desktop
              ? Promise.resolve(getDesktopNativeNotificationAvailability(preference.optedIn))
              : getPushAvailability()
        )
          .then((availability) => {
            if (isCurrentIdentity()) setPushAvailability(availability);
          })
          .catch(() => {
            if (isCurrentIdentity()) setPushAvailability("unavailable");
          });
      }
    } finally {
      if (isCurrentIdentity()) {
        pushMutationAbort.current = null;
        setPushBusy(false);
      }
      operationAbort.abort();
    }
  };

  const setPushPreviewPreference = (next: boolean) => {
    if (!currentUser) return;
    const identity = { userId: currentUser.id, accessGeneration };
    const previous = preference.hidePreview;
    const operationId = ++pushMutation.current;
    pushMutationAbort.current?.abort();
    pushMutationAbort.current = null;
    const isCurrentIdentity = () => {
      const auth = useAuthStore.getState();
      return (
        pushMutation.current === operationId &&
        auth.user?.id === identity.userId &&
        auth.accessGeneration === identity.accessGeneration
      );
    };
    // This is server-controlled UI: reflect the user's choice before the
    // serialized native/browser bind starts, then restore this exact user's
    // prior value only if this mutation remains authoritative.
    setHidePreview(identity.userId, next);
    setPushBusy(true);
    setPushError(null);
    void (async () => {
      try {
        if (preference.optedIn && !desktop) {
          if (native) {
            const plugin = nativeMessaging();
            if (!plugin) throw new Error("Preview privacy could not be updated. Please try again.");
            await plugin.grantConsent();
            if (!(await reconcileNativePushToken(identity, plugin, next, isCurrentIdentity)))
              throw new Error("Preview privacy could not be updated. Please try again.");
          } else {
            await reconcilePushSubscription(next);
          }
        }
      } catch (error) {
        if (isCurrentIdentity()) {
          setHidePreview(identity.userId, previous);
          setPushError(
            error instanceof Error ? error.message : "Preview privacy could not be updated. Please try again.",
          );
        }
      } finally {
        if (isCurrentIdentity()) setPushBusy(false);
      }
    })();
  };

  const pushDescription = nativeRegistrationRetry
    ? "Notification permission is on, but this phone still needs to finish registering."
    : pushAvailability === "denied"
      ? native
        ? "Phone notification permission is denied. Open Settings to opt in."
        : desktop
          ? "Desktop notification permission is denied. Change it in your system settings to opt in."
          : "Browser notification permission is denied. Change it in your browser settings to opt in."
      : pushAvailability === "unsupported"
        ? native
          ? "Task notifications are unavailable in this app version."
          : desktop
            ? "Task notifications are unavailable in this desktop app."
            : "This browser does not support task notifications."
        : pushAvailability === "unavailable"
          ? "Task notifications are unavailable right now."
          : desktop
            ? "Opt in from this desktop app. Notifications appear on your computer even when Studio is in the background. Turning this off stops them on this computer."
            : `Opt in from this ${native ? "app" : "browser"}. Turning this off removes its saved subscription.`;

  return (
    <main className="style-mira h-app-screen overflow-y-auto bg-background pl-[max(1.5rem,var(--app-inset-left))] pr-[max(1.5rem,var(--app-inset-right))] pt-[max(14px,var(--app-inset-top))] pb-[max(2.5rem,var(--app-inset-bottom))] text-sm sm:pl-[max(2.5rem,var(--app-inset-left))] sm:pr-[max(2.5rem,var(--app-inset-right))]">
      <div className="mx-auto w-full max-w-3xl">
        <SettingsBackButton />

        <header className="mb-8">
          <h1 className="font-heading text-2xl font-semibold text-foreground">Agent settings</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">Defaults for your agent chats.</p>
        </header>

        <ConnectAgentsSection />

        <div className="flex flex-col gap-6">
          <section className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
              <SettingsSectionHeading
                icon={Bot}
                title="Main agent"
                description="New chats start with this model. You can still override it from the chat composer."
                className="sm:flex-1"
              />
              <AgentModelSelector
                model={defaultModel}
                favoriteModel={defaultModel}
                reasoningEffort={reasoning}
                onModelChange={setDefaultModel}
                onFavoriteModelChange={setDefaultModel}
                onReasoningEffortChange={setReasoning}
                compact
              />
            </div>
          </section>

          <ProviderSubscriptionsSection />

          <ModelAvailabilitySection />

          <section className="space-y-3">
            <SettingsSectionHeading
              icon={ImageIcon}
              title="Default image model"
              titleId={imageGroupId}
              description="Agent image requests use this model unless you change it here."
            />
            <RadioGroup
              aria-labelledby={imageGroupId}
              value={imageModel}
              onValueChange={(value) => {
                const option = IMAGE_MODEL_OPTIONS.find((candidate) => candidate.id === value);
                if (option) setImageModel(option.id);
              }}
              className="gap-2"
            >
              {imageModelOptions.map((option) => (
                <ImageModelOption
                  key={option.id}
                  id={`${imageGroupId}-${option.id}`}
                  model={option}
                  {...(isMediaModelAllowedByTeam(teamImageAllowlist, option.id)
                    ? {}
                    : { blockedReason: TEAM_BLOCKED_REASON })}
                  selected={option.id === imageModel}
                />
              ))}
            </RadioGroup>
          </section>

          <section className="space-y-3">
            <SettingsSectionHeading
              icon={Clapperboard}
              title="Default video model"
              titleId={videoGroupId}
              description="Agent video requests use this model unless you change it here."
            />
            <RadioGroup
              aria-labelledby={videoGroupId}
              value={videoModel}
              onValueChange={(value) => {
                const option = VIDEO_MODEL_OPTIONS.find((candidate) => candidate.id === value);
                if (option) setVideoModel(option.id);
              }}
              className="gap-2"
            >
              {videoModelOptions.map((option) => (
                <VideoModelOption
                  key={option.id}
                  id={`${videoGroupId}-${option.id}`}
                  model={option}
                  {...(isMediaModelAllowedByTeam(teamVideoAllowlist, option.id)
                    ? {}
                    : { blockedReason: TEAM_BLOCKED_REASON })}
                  selected={option.id === videoModel}
                />
              ))}
            </RadioGroup>
          </section>

          <section className="space-y-3">
            <div className="flex items-start justify-between gap-4">
              <SettingsSectionHeading icon={Bell} title="Task notifications" description={pushDescription} />
              <Switch
                aria-label="Enable task notifications"
                checked={preference.optedIn && pushAvailability === "subscribed"}
                disabled={
                  pushBusy ||
                  pushAvailability === "unsupported" ||
                  pushAvailability === "denied" ||
                  pushAvailability === "unavailable"
                }
                onCheckedChange={(next) => void setPushEnabled(next)}
              />
            </div>
            {native && pushAvailability === "denied" && canOpenIOSSettings() ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  const identity = currentUser ? { userId: currentUser.id, accessGeneration } : null;
                  const isCurrent = () => {
                    const auth = useAuthStore.getState();
                    return Boolean(
                      identity &&
                        auth.user?.id === identity.userId &&
                        auth.accessGeneration === identity.accessGeneration,
                    );
                  };
                  void openIOSSettings().then((opened) => {
                    if (!isCurrent()) return;
                    if (opened) setAwaitingNativePermissionRecovery(true);
                    else setPushError("Could not open phone settings. Please try again.");
                  });
                }}
                disabled={pushBusy}
              >
                Open phone settings
              </Button>
            ) : null}
            {native && nativeRegistrationRetry ? (
              <Button variant="outline" size="sm" onClick={() => void setPushEnabled(true)} disabled={pushBusy}>
                Retry registration
              </Button>
            ) : null}
            <div className="flex items-start justify-between gap-4 pt-3">
              <SettingsSectionHeading
                icon={EyeOff}
                title="Hide preview text"
                description={`Use a generic notification preview on this ${native ? "device" : "browser"}.`}
              />
              <Switch
                aria-label="Hide notification preview text"
                checked={hidePreview}
                disabled={pushBusy}
                onCheckedChange={setPushPreviewPreference}
              />
            </div>
            <ChatNotificationSettings />
            {pushError ? (
              <Alert variant="destructive">
                <AlertDescription>{pushError}</AlertDescription>
              </Alert>
            ) : null}
          </section>

          <Separator className="my-1" />

          <section className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
              <SettingsSectionHeading
                icon={Volume2}
                title="Completion sound"
                description="Play a soft chime when the agent finishes a turn or pauses to ask you something."
                className="sm:flex-1"
              />
              <div className="flex shrink-0 items-center justify-between gap-3">
                <Button variant="outline" size="sm" onClick={playCompletionChime}>
                  <Volume2 aria-hidden="true" />
                  Play sound
                </Button>
                <Switch
                  aria-label="Play a sound when the agent finishes"
                  checked={soundEnabled}
                  onCheckedChange={(next) => {
                    setSoundEnabled(next);
                    if (next) playCompletionChime();
                  }}
                />
              </div>
            </div>
          </section>

          <Separator className="my-1" />

          <section className="space-y-3">
            <div className="flex items-start justify-between gap-4">
              <SettingsSectionHeading
                icon={Mic}
                title="Voice input"
                description="OpenAI Whisper quickly turns recordings into editable prompt text. Audio usage appears under Other."
              />
              <Badge variant="outline">whisper-1</Badge>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
