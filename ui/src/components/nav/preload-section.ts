import type { NavSectionId } from "./section-for-path";

/**
 * The page code each section opens first. Starting these loads when the pointer reaches a rail item, or
 * while the app is idle, means the first click on a section finds its code already in hand instead of
 * waiting for it. The specifiers are the ones App.tsx lazy-loads, so the browser reuses the same chunks.
 */
const LOADERS: Record<NavSectionId, ReadonlyArray<() => Promise<unknown>>> = {
  tasks: [() => import("../../pages/HomePage"), () => import("../../pages/RecentsPage")],
  projects: [() => import("../../pages/ProjectsPage"), () => import("../../pages/ProjectCanvasPage")],
  messages: [() => import("../../pages/MessagesPage"), () => import("../../pages/ChatPage")],
  explore: [() => import("../../pages/NewTaskPage")],
  settings: [
    () => import("../../pages/AccountSettingsPage"),
    () => import("../../pages/AgentSettingsPage"),
    () => import("../../pages/TeamSettingsPage"),
  ],
  admin: [() => import("../../pages/AdminDashboardPage")],
};

const started = new Set<NavSectionId>();

/** Starts loading a section's pages once; a failed load is forgotten so a later try can run again. */
export function preloadSection(id: NavSectionId): void {
  if (started.has(id)) return;
  started.add(id);
  for (const load of LOADERS[id]) {
    load().catch(() => started.delete(id));
  }
}

/** Preloads the sections one after another once the browser is idle, so none of them competes with the page. */
export function preloadSectionsWhenIdle(ids: readonly NavSectionId[]): () => void {
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queue = ids.filter((id) => !started.has(id));
  const next = () => {
    const id = queue.shift();
    if (cancelled || !id) return;
    preloadSection(id);
    timer = setTimeout(next, 400);
  };
  timer = setTimeout(next, 1500);
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}
