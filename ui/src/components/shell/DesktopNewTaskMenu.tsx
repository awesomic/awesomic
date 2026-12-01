import { useLocation, useNavigate } from "react-router-dom";
import { useDesktopNewTaskEvent } from "@/hooks/use-desktop-new-task-event";
import { isDesktopApp } from "@/lib/desktop-shell";
import { newChatNavigation } from "@/lib/new-chat-destination";
import { useAuthStore } from "@/stores/auth-store";

/**
 * The desktop app's tray menu and File > New Task (⌘N). Mounted once at the app root so
 * the menu works from every page a signed-in user can be on — the studio shell and the
 * full-window pages outside it (settings, admin, profiles). Mirrors the sidebar's New
 * task button: anyone signed in can start one (without a plan it waits On hold).
 */
export function DesktopNewTaskMenu() {
  const signedIn = useAuthStore((s) => s.user !== null);
  if (!signedIn || !isDesktopApp()) return null;
  return <SignedInDesktopNewTaskMenu />;
}

function SignedInDesktopNewTaskMenu() {
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  useDesktopNewTaskEvent(() => navigate(...newChatNavigation(pathname, search)));
  return null;
}
