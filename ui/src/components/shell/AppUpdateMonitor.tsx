import { useEffect } from "react";
import { toast } from "sonner";
import {
  appUpdateSafetyRegistry,
  buildAppUpdateNavigationUrl,
  createAppUpdateChecker,
  readAppUpdateNavigationTarget,
  removeCompletedAppUpdateNavigationParam,
  serializeReloadAttempt,
  shouldSuppressReloadAttempt,
} from "@/lib/app-update";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { APP_UPDATE_TOAST_CLASS, AppUpdateToast } from "./app-update-toast";

const UPDATE_TOAST_ID = "studio-app-update";
const UPDATE_CHECK_INTERVAL_MS = 5 * 60_000;

function readReloadAttempt(): string | null {
  try {
    return window.sessionStorage.getItem(STORAGE_KEYS.appUpdateReloadAttempt);
  } catch {
    return null;
  }
}

function rememberReloadAttempt(buildId: string): void {
  try {
    window.sessionStorage.setItem(STORAGE_KEYS.appUpdateReloadAttempt, serializeReloadAttempt(buildId));
  } catch {
    // A blocked sessionStorage write must not make the installed app stale.
  }
}

export function AppUpdateMonitor({ currentBuildId }: { currentBuildId: string }) {
  useEffect(() => {
    const cleanedUrl = removeCompletedAppUpdateNavigationParam(window.location.href, currentBuildId);
    if (cleanedUrl) window.history.replaceState(window.history.state, "", cleanedUrl);
  }, [currentBuildId]);

  useEffect(() => {
    if (!currentBuildId.trim()) return;

    let disposed = false;
    const attemptedNavigationTarget = readAppUpdateNavigationTarget(window.location.href);
    const failedNavigationTarget = attemptedNavigationTarget !== currentBuildId ? attemptedNavigationTarget : null;
    let pendingBuildId: string | null = failedNavigationTarget;
    let navigating = false;
    const checker = createAppUpdateChecker({ currentBuildId, pageUrl: window.location.href });

    const navigateToBuild = (buildId: string, manual = false) => {
      if (disposed || navigating || (!manual && shouldSuppressReloadAttempt(readReloadAttempt(), buildId))) return;
      navigating = true;
      rememberReloadAttempt(buildId);
      toast.dismiss(UPDATE_TOAST_ID);
      window.location.replace(buildAppUpdateNavigationUrl(window.location.href, buildId));
    };

    const showUpdateNotice = (buildId: string) => {
      const reload = () => {
        toast.dismiss(UPDATE_TOAST_ID);
        if (window.confirm("Reload Awesomic now? Unsaved work on this screen may be lost.")) {
          navigateToBuild(buildId, true);
        } else {
          window.setTimeout(() => {
            if (!disposed) showUpdateNotice(buildId);
          }, 500);
        }
      };
      toast.custom(() => <AppUpdateToast onReload={reload} onDismiss={() => toast.dismiss(UPDATE_TOAST_ID)} />, {
        id: UPDATE_TOAST_ID,
        duration: Number.POSITIVE_INFINITY,
        className: APP_UPDATE_TOAST_CLASS,
      });
    };

    const applyPendingUpdate = () => {
      if (!pendingBuildId) return;
      if (pendingBuildId === failedNavigationTarget) showUpdateNotice(pendingBuildId);
      else if (shouldSuppressReloadAttempt(readReloadAttempt(), pendingBuildId)) return;
      else if (appUpdateSafetyRegistry.canAutoReload()) navigateToBuild(pendingBuildId);
      else showUpdateNotice(pendingBuildId);
    };

    const check = async () => {
      const latestBuildId = await checker.check();
      if (disposed || !latestBuildId || shouldSuppressReloadAttempt(readReloadAttempt(), latestBuildId)) return;
      pendingBuildId = latestBuildId;
      applyPendingUpdate();
    };

    const onPageShow = () => void check();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") void check();
    };
    const onOnline = () => void check();
    const unsubscribeSafety = appUpdateSafetyRegistry.subscribe(applyPendingUpdate);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    const interval = window.setInterval(() => {
      if (document.visibilityState === "visible") void check();
    }, UPDATE_CHECK_INTERVAL_MS);
    queueMicrotask(() => {
      applyPendingUpdate();
      void check();
    });

    return () => {
      disposed = true;
      window.clearInterval(interval);
      unsubscribeSafety();
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      toast.dismiss(UPDATE_TOAST_ID);
    };
  }, [currentBuildId]);

  return null;
}
