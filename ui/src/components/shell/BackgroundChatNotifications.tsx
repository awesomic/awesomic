import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { chatNotificationsApi } from "../../api/chat-notifications";
import {
  type ChatActivityNotification,
  type ChatActivitySnapshot,
  reconcileChatActivityNotifications,
} from "../../lib/chat-activity-notifications";
import { isChatV1Enabled } from "../../lib/chat-v1";
import {
  backgroundChatNotificationKind,
  closeDesktopTaskNotifications,
  desktopTaskRoute,
  showDesktopTaskNotification,
} from "../../lib/desktop-native-notifications";
import { isDesktopApp } from "../../lib/desktop-shell";
import { useAuthStore } from "../../stores/auth-store";
import { useTaskStore } from "../../stores/task-store";
import { pushPreferenceForUser, useUserPreferencesStore } from "../../stores/user-preferences-store";
import { isMobileViewport } from "../ui/use-mobile";
import { CHAT_ACTIVITY_TOAST_CLASS, ChatActivityToast } from "./chat-activity-toast";

const NOTIFICATION_DURATION_MS = 8_000;

interface BackgroundChatNotificationsProps {
  activeTaskId: string | null;
  notify?: (notification: ChatActivityNotification, onOpen: () => void) => void;
}

function showBackgroundChatNotification(notification: ChatActivityNotification, onOpen: () => void): void {
  const toastId = `chat-activity:${notification.taskId}:${notification.activityAt}`;
  toast.custom(
    () => (
      <ChatActivityToast
        title={notification.title}
        onOpen={() => {
          toast.dismiss(toastId);
          onOpen();
        }}
        onDismiss={() => toast.dismiss(toastId)}
      />
    ),
    { id: toastId, duration: NOTIFICATION_DURATION_MS, className: CHAT_ACTIVITY_TOAST_CLASS },
  );
}

/**
 * Turns the shell's existing task refresh into compact, deduped notifications.
 * It deliberately owns no network subscription; AgentSessionProvider remains
 * the sole SSE path and task-store remains the background activity projection.
 */
export function BackgroundChatNotifications({ activeTaskId, notify }: BackgroundChatNotificationsProps) {
  const navigate = useNavigate();
  const userId = useAuthStore((state) => state.user?.id);
  const accessGeneration = useAuthStore((state) => state.accessGeneration);
  const preference = useUserPreferencesStore((state) => pushPreferenceForUser(state.pushPreferencesByUserId, userId));
  const tasks = useTaskStore((state) => state.tasks);
  const desktopApp = isDesktopApp();
  const snapshotRef = useRef<ChatActivitySnapshot | null>(null);
  const [isDocumentVisible, setIsDocumentVisible] = useState(() => document.visibilityState === "visible");

  useEffect(() => {
    if (!desktopApp) return;
    const syncVisibility = () => setIsDocumentVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, [desktopApp]);

  useEffect(() => {
    return () => closeDesktopTaskNotifications();
  }, [accessGeneration, userId]);

  useEffect(() => {
    const routeActiveTaskId = desktopApp && !isDocumentVisible ? null : activeTaskId;
    const result = reconcileChatActivityNotifications(snapshotRef.current, tasks, routeActiveTaskId);
    snapshotRef.current = result.snapshot;
    const emit =
      notify ??
      ((notification: ChatActivityNotification, onOpen: () => void) => {
        const kind = backgroundChatNotificationKind(isDesktopApp(), preference.optedIn, isMobileViewport());
        if (kind === "none") return;
        if (kind === "desktop-native" && userId) {
          const auth = useAuthStore.getState();
          if (isChatV1Enabled(auth.user)) {
            void chatNotificationsApi
              .get(notification.taskId)
              .then((value) => {
                const current = useAuthStore.getState();
                if (
                  value.level !== "off" &&
                  current.user?.id === userId &&
                  current.accessGeneration === accessGeneration
                )
                  showDesktopTaskNotification(userId, preference.hidePreview, notification, onOpen);
              })
              .catch(() => {});
          } else showDesktopTaskNotification(userId, preference.hidePreview, notification, onOpen);
          return;
        }
        showBackgroundChatNotification(notification, onOpen);
      });

    for (const notification of result.notifications) {
      const notificationIdentity = userId ? { userId, accessGeneration } : null;
      emit(notification, () => {
        if (notificationIdentity) {
          const auth = useAuthStore.getState();
          if (
            auth.user?.id !== notificationIdentity.userId ||
            auth.accessGeneration !== notificationIdentity.accessGeneration
          ) {
            return;
          }
        }
        navigate(desktopTaskRoute(notification.taskId), { viewTransition: true });
      });
    }
  }, [
    accessGeneration,
    activeTaskId,
    desktopApp,
    isDocumentVisible,
    navigate,
    notify,
    preference.hidePreview,
    preference.optedIn,
    tasks,
    userId,
  ]);

  return null;
}
