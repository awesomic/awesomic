import { describe, expect, mock, test } from "bun:test";
import { useAuthStore } from "../../stores/auth-store";
import { resetLiveAuthenticatedState } from "../../stores/authenticated-state-registry";
import { useTaskStore } from "../../stores/task-store";
import { rememberOwnChatRead, startOwnChatRead } from "../new-chat-destination";
import { consumeNewTaskPromptFocusRequest } from "../new-task-prompt-events";
import { chatTabTarget, middleClickProps, newChatTab, openNewChatTab } from "../tab-targets";

describe("chatTabTarget", () => {
  test("opens a chat by id, named by its title, then its brief", () => {
    expect(chatTabTarget({ id: "task 1", title: "  Launch video ", brief: "brief" })).toEqual({
      kind: "chat",
      path: "/tasks/task%201",
      title: "Launch video",
    });
    expect(chatTabTarget({ id: "t", title: null, brief: "Пости про Supernova" }).title).toBe("Пости про Supernova");
    expect(chatTabTarget({ id: "t", title: " ", brief: "" }).title).toBe("Chat");
  });
});

describe("middleClickProps", () => {
  function mouse(button: number) {
    return { button, preventDefault: mock(() => undefined), stopPropagation: mock(() => undefined) };
  }

  test("opens on a middle click and keeps the browser from autoscrolling", () => {
    const open = mock(() => undefined);
    const props = middleClickProps(open);
    const down = mouse(1);
    props.onMouseDown(down as never);
    expect(down.preventDefault).toHaveBeenCalled();
    const click = mouse(1);
    props.onAuxClick(click as never);
    expect(open).toHaveBeenCalledTimes(1);
    expect(click.preventDefault).toHaveBeenCalled();
  });

  test("ignores the primary and secondary buttons", () => {
    const open = mock(() => undefined);
    const props = middleClickProps(open);
    props.onAuxClick(mouse(2) as never);
    props.onMouseDown(mouse(0) as never);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("openNewChatTab", () => {
  test("opens the New chat tab and leaves a focus request for the page to claim", () => {
    const opened: unknown[] = [];
    openNewChatTab((tab) => opened.push(tab));
    expect(opened).toEqual([newChatTab()]);
    expect(consumeNewTaskPromptFocusRequest()).toBe(true);
  });

  test("an account with a chat gets Recents; a signed-in account the read found empty is not asked here", () => {
    useAuthStore.setState({ user: { id: "user-1" } as never });
    useTaskStore.setState({ tasks: [{ id: "t", createdBy: "user-1" } as never] });
    expect(newChatTab()).toEqual({ kind: "preview", path: "/recents", title: "Recents" });
    useTaskStore.setState({ tasks: [] });
    useAuthStore.setState({ user: null });
  });

  test("before the first chat it opens Explore and leaves the focus request for the Explore page to claim", () => {
    useAuthStore.setState({ user: { id: "user-1" } as never });
    rememberOwnChatRead("user-1", false, startOwnChatRead());
    const opened: unknown[] = [];
    openNewChatTab((tab) => opened.push(tab));
    expect(opened).toEqual([{ kind: "preview", path: "/explore", title: "Explore" }]);
    expect(consumeNewTaskPromptFocusRequest()).toBe(true);
    useAuthStore.setState({ user: null });
    resetLiveAuthenticatedState();
  });
});
