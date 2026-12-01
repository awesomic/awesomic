import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useTaskNotificationFollowing } from "../../../hooks/use-task-notification-following";
import { TaskNotificationFollowControl } from "../TaskNotificationFollowControl";

let root: Root | null = null;

beforeAll(() => {
  const { window } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

function mount(following: boolean, save: (taskId: string, next: boolean) => Promise<{ following: boolean }>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  function Harness() {
    const controller = useTaskNotificationFollowing({ taskId: "task-a", following, identityKey: "user-a:1", save });
    return <TaskNotificationFollowControl controller={controller} />;
  }
  act(() => root?.render(<Harness />));
  return container;
}

describe("TaskNotificationFollowControl", () => {
  test("optimistically follows and keeps the server result", async () => {
    const calls: unknown[][] = [];
    const container = mount(false, async (...args) => {
      calls.push(args);
      return { following: true };
    });
    const button = container.querySelector("button");
    expect(button?.textContent).toBe("Follow");
    await act(async () => button?.click());
    expect(calls).toEqual([["task-a", true]]);
    expect(button?.textContent).toBe("Unfollow");
  });

  test("rolls an optimistic unfollow back when the server rejects it", async () => {
    const container = mount(true, async () => {
      throw new Error("fixture rejection");
    });
    const button = container.querySelector("button");
    await act(async () => button?.click());
    expect(button?.textContent).toBe("Unfollow");
  });
});
