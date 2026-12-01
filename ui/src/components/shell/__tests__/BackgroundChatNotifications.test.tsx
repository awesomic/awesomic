import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { toast } from "sonner";
import type { ChatActivityNotification } from "../../../lib/chat-activity-notifications";
import type { Task } from "../../../stores/task-store";
import { makeStorage } from "../../../test-utils/storage-polyfill";

if (typeof globalThis.localStorage === "undefined") {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: makeStorage() });
}
if (typeof globalThis.sessionStorage === "undefined") {
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, writable: true, value: makeStorage() });
}

const { useTaskStore } = await import("../../../stores/task-store");
const { useAuthStore } = await import("../../../stores/auth-store");
const { useUserPreferencesStore } = await import("../../../stores/user-preferences-store");
const { BackgroundChatNotifications } = await import("../BackgroundChatNotifications");

let root: Root | null = null;
let visibilityState: DocumentVisibilityState = "visible";
const notificationCalls: Array<{ notification: ChatActivityNotification; onOpen: () => void }> = [];
const notify = (notification: ChatActivityNotification, onOpen: () => void) => {
  notificationCalls.push({ notification, onOpen });
};

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static instances: FakeNotification[] = [];
  onclick: ((event: Event) => void) | null = null;
  onclose: ((event: Event) => void) | null = null;
  closed = false;

  constructor(_title: string, _options?: NotificationOptions) {
    FakeNotification.instances.push(this);
  }

  close() {
    this.closed = true;
    this.onclose?.(new Event("close"));
  }
}

function task(id: string, activityAt: string): Task {
  return {
    id,
    title: `Chat ${id}`,
    brief: `Brief ${id}`,
    runId: null,
    artifactRunId: null,
    status: "completed",
    createdAt: "2026-08-10T10:00:00.000Z",
    lastActivityAt: activityAt,
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: "user-1",
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: "project-1",
    participants: [],
    notificationFollowing: true,
  };
}

function user(id: string) {
  return {
    id,
    email: `${id}@example.test`,
    name: id,
    role: "user" as const,
    avatarUrl: null,
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

function setPhoneViewport(phone: boolean) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }),
  });
}

function activityToastCount(taskId: string, activityAt: string): number {
  const id = `chat-activity:${taskId}:${activityAt}`;
  return toast.getHistory().filter((entry) => entry.id === id).length;
}

function Pathname() {
  return <output data-testid="pathname">{useLocation().pathname}</output>;
}

function mount(activeTaskId: string | null, useDefaultNotifier = false) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <MemoryRouter initialEntries={[activeTaskId ? `/tasks/${activeTaskId}` : "/recents"]}>
        <BackgroundChatNotifications activeTaskId={activeTaskId} notify={useDefaultNotifier ? undefined : notify} />
        <Pathname />
      </MemoryRouter>,
    );
  });
  return container;
}

beforeAll(() => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibilityState,
  });
});

beforeEach(() => {
  visibilityState = "visible";
  FakeNotification.instances = [];
  useAuthStore.setState({ user: user("user-1"), token: "token-1", accessGeneration: 1, isLoading: false });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  notificationCalls.length = 0;
  useTaskStore.setState({ tasks: [], loading: false, error: null });
  useAuthStore.setState({ user: null, token: null, accessGeneration: 0, isLoading: false });
  useUserPreferencesStore.setState({ pushPreferencesByUserId: {} });
  delete (window as Window & { todesktop?: unknown }).todesktop;
  delete (globalThis as { Notification?: unknown }).Notification;
  delete (window as Window & { matchMedia?: unknown }).matchMedia;
});

describe("BackgroundChatNotifications", () => {
  test("emits one compact toast for a background chat advance and opens that chat", () => {
    useTaskStore.setState({
      tasks: [task("active", "2026-08-10T11:00:00.000Z"), task("other", "2026-08-10T11:00:00.000Z")],
    });
    const container = mount("active");

    expect(notificationCalls).toHaveLength(0);
    act(() => {
      useTaskStore.getState().updateTask("other", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });

    expect(notificationCalls).toHaveLength(1);
    expect(notificationCalls[0]?.notification).toEqual({
      taskId: "other",
      title: "Chat other",
      activityAt: "2026-08-10T11:01:00.000Z",
    });

    act(() => notificationCalls[0]?.onOpen());
    expect(container.querySelector('[data-testid="pathname"]')?.textContent).toBe("/tasks/other");
  });

  test("shows the in-app toast on a desktop-width browser", () => {
    setPhoneViewport(false);
    useTaskStore.setState({ tasks: [task("other", "2026-08-10T11:00:00.000Z")] });
    mount(null, true);

    act(() => {
      useTaskStore.getState().updateTask("other", { lastActivityAt: "2026-08-10T11:05:00.000Z" });
    });

    expect(activityToastCount("other", "2026-08-10T11:05:00.000Z")).toBe(1);
  });

  test("the desktop toast is the chat-activity pill: stack class, 8s duration, Open dismisses and navigates", () => {
    setPhoneViewport(false);
    useTaskStore.setState({ tasks: [task("other", "2026-08-10T11:00:00.000Z")] });
    const container = mount(null, true);

    act(() => {
      useTaskStore.getState().updateTask("other", { lastActivityAt: "2026-08-10T11:07:00.000Z" });
    });

    const id = "chat-activity:other:2026-08-10T11:07:00.000Z";
    const entry = toast.getHistory().find((item) => item.id === id) as
      | { className?: string; duration?: number; jsx?: ReactElement }
      | undefined;
    expect(entry?.className).toBe("chat-activity-toast");
    expect(entry?.duration).toBe(8_000);

    const dismissed: Array<string | number | undefined> = [];
    const originalDismiss = toast.dismiss;
    // Record only: Sonner's real dismiss schedules through requestAnimationFrame, which this DOM lacks.
    toast.dismiss = ((toastId?: string | number) => {
      dismissed.push(toastId);
      return toastId ?? "";
    }) as typeof toast.dismiss;
    try {
      const pill = document.createElement("div");
      document.body.appendChild(pill);
      const pillRoot = createRoot(pill);
      act(() => pillRoot.render(entry?.jsx ?? null));
      act(() => (pill.querySelector('button[aria-label="Open Chat other"]') as HTMLButtonElement).click());
      act(() => pillRoot.unmount());
    } finally {
      toast.dismiss = originalDismiss;
    }

    expect(dismissed).toEqual([id]);
    expect(container.querySelector('[data-testid="pathname"]')?.textContent).toBe("/tasks/other");
  });

  test("shows no in-app toast on a phone", () => {
    setPhoneViewport(true);
    useTaskStore.setState({ tasks: [task("other", "2026-08-10T11:00:00.000Z")] });
    mount(null, true);

    act(() => {
      useTaskStore.getState().updateTask("other", { lastActivityAt: "2026-08-10T11:06:00.000Z" });
    });

    expect(activityToastCount("other", "2026-08-10T11:06:00.000Z")).toBe(0);
  });

  test("does not emit for an advance in the currently open chat while visible", () => {
    Object.assign(window, { todesktop: {} });
    useTaskStore.setState({ tasks: [task("active", "2026-08-10T11:00:00.000Z")] });
    mount("active");

    act(() => {
      useTaskStore.getState().updateTask("active", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });

    expect(notificationCalls).toHaveLength(0);
  });

  test("shows one native notification for the currently open chat while the desktop app is hidden", () => {
    Object.assign(window, { todesktop: {} });
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: FakeNotification });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-1": { hidePreview: false, optedIn: true } },
    });
    useTaskStore.setState({ tasks: [task("active", "2026-08-10T11:00:00.000Z")] });
    mount("active", true);

    act(() => {
      visibilityState = "hidden";
      document.dispatchEvent(new window.Event("visibilitychange"));
      useTaskStore.getState().updateTask("active", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });

    expect(FakeNotification.instances).toHaveLength(1);

    act(() => {
      document.dispatchEvent(new window.Event("visibilitychange"));
      visibilityState = "visible";
      document.dispatchEvent(new window.Event("visibilitychange"));
      visibilityState = "hidden";
      document.dispatchEvent(new window.Event("visibilitychange"));
    });

    expect(FakeNotification.instances).toHaveLength(1);

    act(() => {
      useTaskStore.getState().updateTask("active", { lastActivityAt: "2026-08-10T11:02:00.000Z" });
    });

    expect(FakeNotification.instances).toHaveLength(2);
  });

  test("a hidden desktop window notifies from the poll's one-page refresh, and an unchanged page re-renders nothing", () => {
    Object.assign(window, { todesktop: {} });
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: FakeNotification });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-1": { hidePreview: false, optedIn: true } },
    });
    useTaskStore.setState({
      tasks: [task("busy", "2026-08-10T11:00:00.000Z"), task("quiet", "2026-08-10T10:30:00.000Z")],
    });
    mount(null, true);
    act(() => {
      visibilityState = "hidden";
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
    const before = useTaskStore.getState().tasks;

    // The desktop poll merges its page through `ingestTaskPage`; nothing new.
    act(() => {
      useTaskStore
        .getState()
        .ingestTaskPage([task("busy", "2026-08-10T11:00:00.000Z"), task("quiet", "2026-08-10T10:30:00.000Z")], 1);
    });
    expect(useTaskStore.getState().tasks).toBe(before);
    expect(FakeNotification.instances).toHaveLength(0);

    // Next tick: one chat moved on while the window was minimized.
    act(() => {
      useTaskStore.getState().ingestTaskPage([task("busy", "2026-08-10T11:05:00.000Z")], 2);
    });
    expect(FakeNotification.instances).toHaveLength(1);
    expect(useTaskStore.getState().tasks[1]).toBe(before[1]);
  });

  test("keeps the hidden active chat suppressed in an ordinary browser", () => {
    useTaskStore.setState({ tasks: [task("active", "2026-08-10T11:00:00.000Z")] });
    mount("active");

    act(() => {
      visibilityState = "hidden";
      document.dispatchEvent(new window.Event("visibilitychange"));
      useTaskStore.getState().updateTask("active", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });

    expect(notificationCalls).toHaveLength(0);
  });

  test("does not emit for an accessible background chat the user does not follow", () => {
    useTaskStore.setState({
      tasks: [{ ...task("other", "2026-08-10T11:00:00.000Z"), notificationFollowing: false }],
    });
    mount(null);
    act(() => {
      useTaskStore.getState().updateTask("other", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });
    expect(notificationCalls).toHaveLength(0);
  });

  test("does not open a stale task notification after the authenticated account changes", () => {
    useTaskStore.setState({ tasks: [task("other", "2026-08-10T11:00:00.000Z")] });
    const container = mount(null);
    act(() => {
      useTaskStore.getState().updateTask("other", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });
    expect(notificationCalls).toHaveLength(1);

    act(() => {
      useAuthStore.setState({ user: user("user-2"), token: "token-2", accessGeneration: 2 });
      notificationCalls[0]?.onOpen();
    });

    expect(container.querySelector('[data-testid="pathname"]')?.textContent).toBe("/recents");
  });

  test("closes a native desktop notification when the authenticated account changes", () => {
    Object.assign(window, { todesktop: {} });
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: FakeNotification });
    useUserPreferencesStore.setState({
      pushPreferencesByUserId: { "user-1": { hidePreview: false, optedIn: true } },
    });
    useTaskStore.setState({ tasks: [task("other", "2026-08-10T11:00:00.000Z")] });
    mount(null, true);

    act(() => {
      useTaskStore.getState().updateTask("other", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });
    expect(FakeNotification.instances).toHaveLength(1);

    act(() => {
      useAuthStore.setState({ user: user("user-2"), token: "token-2", accessGeneration: 2 });
    });
    expect(FakeNotification.instances[0]?.closed).toBe(true);
  });

  test("opens the normalized exact-task route", () => {
    useTaskStore.setState({ tasks: [task("other task", "2026-08-10T11:00:00.000Z")] });
    const container = mount(null);
    act(() => {
      useTaskStore.getState().updateTask("other task", { lastActivityAt: "2026-08-10T11:01:00.000Z" });
    });

    act(() => notificationCalls[0]?.onOpen());

    expect(container.querySelector('[data-testid="pathname"]')?.textContent).toBe("/tasks/other%20task");
  });
});
