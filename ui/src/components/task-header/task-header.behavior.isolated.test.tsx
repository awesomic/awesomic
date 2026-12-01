import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type React from "react";
import { act, cloneElement, createContext, useContext, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { WorkItem } from "@/api/chat-v1-types";
import type { WorkItemDetail } from "@/api/work-items";
import type { ChatMenuItem } from "@/components/task/chat-menu";

const { window } = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
  window,
  document: window.document,
  navigator: window.navigator,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
class ApiError extends Error {
  constructor(public status: number) {
    super("conflict");
  }
}
const item: WorkItem = {
  id: "work",
  teamId: "team",
  projectId: "project",
  title: "Launch",
  description: "Brief",
  doneCriteria: [],
  stage: "todo",
  assigneeKind: "agent",
  assigneeUserId: null,
  agentProvider: "codex",
  version: 1,
  createdBy: null,
  createdVia: "manual",
  migratedAt: null,
  completedAt: null,
  archivedAt: null,
  createdAt: "now",
  updatedAt: "now",
};
const detail: WorkItemDetail = {
  workItem: item,
  chats: [
    {
      id: "primary",
      workItemId: item.id,
      chatId: "chat",
      role: "primary",
      linkedVia: "manual",
      linkedBy: null,
      linkedAt: "now",
      unlinkedAt: null,
      unlinkedBy: null,
      title: "Primary conversation",
      kind: "agent_session",
    },
  ],
  hiddenChats: { count: 2 },
  eventsPage: { events: [], nextCursor: null },
};
const get = mock(async () => detail),
  forChat = mock(async () => ({ id: item.id })),
  patch = mock(async () => {
    throw new ApiError(409);
  }),
  start = mock(async () => ({ chatId: "started" })),
  navigate = mock((_path: string) => {}),
  error = mock((_message: string) => {});
let canEdit = true;
let accessGeneration = 0;
let chatV1 = true;
let mobile = false;
mock.module("@/api/client", () => ({
  API_BASE: "",
  ApiError,
  bodyIntegrityHeaders: async () => ({}),
  reportUnauthorized: async () => null,
  request: async () => ({}),
}));
mock.module("@/api/work-items", () => ({ workItemsApi: { get, forChat, patch, start } }));
mock.module("@/api/chats", () => ({ listChats: async () => ({ agents: [], groups: [], direct: [] }) }));
mock.module("sonner", () => ({ toast: { error, success: () => {} } }));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: (select: any) => select({ user: { id: "viewer" }, accessGeneration }),
}));
mock.module("@/lib/chat-v1", () => ({ isChatV1Enabled: () => chatV1 }));
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({ useMobileViewport: () => mobile }));
mock.module("@/hooks/use-teammates", () => ({
  useTeammates: () => ({ teammates: [{ id: "daria", name: "Daria", avatarUrl: null, isViewer: false }] }),
}));
mock.module("@/components/project/generation-byline", () => ({
  ChatPersonAvatar: ({ name }: any) => <i data-avatar={name} />,
}));
mock.module("@/stores/project-store", () => ({ useProjectStore: (select: any) => select({ projects: [] }) }));
mock.module("@/components/assigned-task/task-header-status", () => ({
  TaskHeaderStatus: () => <span>Active</span>,
}));
mock.module("@/components/task/chat-task-breadcrumb", () => ({ ChatTaskBreadcrumb: () => null }));
mock.module("@/components/project/editable-breadcrumb-name", () => ({ EditableBreadcrumbName: () => null }));
mock.module("@/hooks/use-project-by-id", () => ({
  useProjectLookup: () => ({ project: { currentUserCanEdit: canEdit } }),
}));
mock.module("react-router-dom", () => ({
  useNavigate: () => navigate,
  Link: ({ to, children }: any) => <a href={to}>{children}</a>,
}));
const Box = ({ children }: any) => <div>{children}</div>;
// Popover/Drawer honour `open` so a test can prove the chip opens the task editor.
const Overlay = createContext<{ open: boolean; onOpenChange: (open: boolean) => void }>({
  open: false,
  onOpenChange: () => {},
});
const Openable = ({ open, onOpenChange, children }: any) => {
  const [own, setOwn] = useState(false);
  const value = open === undefined ? { open: own, onOpenChange: setOwn } : { open, onOpenChange };
  return <Overlay.Provider value={value}>{children}</Overlay.Provider>;
};
const OpenContent = ({ children }: any) => (useContext(Overlay).open ? <div role="dialog">{children}</div> : null);
const OpenTrigger = ({ children }: any) => {
  const { onOpenChange } = useContext(Overlay);
  return cloneElement(children, { onClick: () => onOpenChange(true) });
};
mock.module("@/components/ui", () => ({
  AlertDialog: ({ open, children }: any) => (open ? <div role="alertdialog">{children}</div> : null),
  AlertDialogContent: Box,
  AlertDialogHeader: Box,
  AlertDialogTitle: Box,
  AlertDialogDescription: Box,
  AlertDialogFooter: Box,
  AlertDialogAction: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  AlertDialogCancel: Box,
  Button: ({ children, variant, size, asChild, ...props }: any) => <button {...props}>{children}</button>,
  Textarea: ({ value, onChange, ...props }: any) => <textarea {...props} data-draft={value} onInput={onChange} />,
  Input: (props: any) => <input {...props} />,
  cn: (...names: unknown[]) => names.filter(Boolean).join(" "),
  Dialog: () => null,
  DialogContent: Box,
  DialogDescription: Box,
  DialogFooter: Box,
  DialogHeader: Box,
  DialogTitle: Box,
  BreadcrumbLink: Box,
  Popover: Openable,
  PopoverContent: OpenContent,
  PopoverTrigger: OpenTrigger,
  Drawer: Openable,
  DrawerContent: OpenContent,
  DrawerHeader: Box,
  DrawerTitle: Box,
  DrawerDescription: Box,
  DropdownMenu: Box,
  DropdownMenuContent: Box,
  DropdownMenuTrigger: Box,
  DropdownMenuItem: ({ children, onSelect, ...props }: any) => (
    <button {...props} onClick={onSelect}>
      {children}
    </button>
  ),
  Select: ({ disabled, children }: any) => <fieldset disabled={disabled}>{children}</fieldset>,
  SelectTrigger: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  SelectValue: () => null,
  SelectContent: Box,
  SelectItem: Box,
  Separator: () => <hr />,
  ToggleGroup: ({ disabled, children, onValueChange, value, type, spacing, ...props }: any) => (
    <fieldset disabled={disabled} data-value={value} {...props}>
      {children}
    </fieldset>
  ),
  ToggleGroupItem: ({ children, value }: any) => <button data-value={value}>{children}</button>,
  Tooltip: Box,
  TooltipContent: Box,
  TooltipTrigger: Box,
}));
mock.module("@/components/tabs/use-route-tab-title", () => ({ useRouteTabTitle: () => {} }));
mock.module("@/components/chat/assistant-markdown", () => ({ AssistantMarkdown: ({ text }: any) => <p>{text}</p> }));
mock.module("@/components/project/assignee-picker/AssigneePicker", () => ({
  AssigneePicker: ({ disabled, onChange }: any) => (
    <button
      disabled={disabled}
      onClick={() =>
        onChange({ kind: "talent", preferredTalentId: "66157" }, { addToProject: false, useTalentBrief: true })
      }
    >
      Talent
    </button>
  ),
}));
const { TaskDescription } = await import("./TaskDescription"),
  { TaskLinks } = await import("./TaskLinks"),
  { TaskDetails } = await import("./TaskHeader"),
  { StartChatEmptyState } = await import("./StartChatEmptyState"),
  { useTaskHeader } = await import("./use-task-header"),
  { useTaskMenuItems } = await import("./use-task-menu-items"),
  { TaskStartSlot } = await import("./TaskStartSlot"),
  { TaskChip } = await import("./TrackTaskAction"),
  { AgentChatStatus, AgentConversationHeader } = await import("@/components/task/AgentConversationHeader");
let root: Root | undefined;
let container: HTMLDivElement;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const render = async (node: React.ReactNode) => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(node);
    await flush();
  });
};
const click = async (text: string) => {
  const b = Array.from(container.querySelectorAll("button")).find((b) => b.textContent === text);
  if (!b) throw Error(`Missing ${text}`);
  await act(async () => {
    b.click();
    await flush();
  });
};
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  canEdit = true;
  chatV1 = true;
  mobile = false;
  get.mockClear();
  forChat.mockClear();
  error.mockClear();
  navigate.mockClear();
  start.mockClear();
  patch.mockClear();
});
test("untrack opens an in-app confirmation before changing task", async () => {
  await render(<TaskDetails chatId="chat" />);
  expect(container.querySelector("[role=alertdialog]")).toBeNull();
  await click("Untrack task");
  expect(container.querySelector("[role=alertdialog]")?.textContent).toContain("The chat stays in Recents");
  expect(patch).not.toHaveBeenCalled();
});
test("a person's task has no Untrack: it archives on both sides from the chat menu instead", async () => {
  for (const assigneeKind of ["person", "talent", "match"] as const) {
    get.mockImplementationOnce(async () => ({ ...detail, workItem: { ...item, assigneeKind } }));
    await render(<TaskDetails chatId="chat" />);
    const labels = Array.from(container.querySelectorAll("button")).map((b) => b.textContent);
    expect(labels).not.toContain("Untrack task");
    await act(async () => root?.unmount());
    container?.remove();
  }
});
test("the status pill lists every stage and saves the one picked", async () => {
  await render(<TaskDetails chatId="chat" />);
  expect(container.querySelector("[aria-label='Task stage']")?.textContent).toBe("To do");
  await click("Blocked");
  expect(patch).toHaveBeenCalledTimes(1);
  expect((patch.mock.calls[0] as unknown[])[1]).toMatchObject({ stage: "blocked" });
});
test("readonly edits disabled", async () => {
  canEdit = false;
  await render(<TaskDetails chatId="chat" />);
  expect((container.querySelector("[aria-label='Task stage']") as HTMLButtonElement | null)?.disabled).toBe(true);
  expect(container.querySelector("h1")?.textContent).toBe("Launch");
  for (const label of ["Talent"])
    expect(Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)?.disabled).toBe(true);
  expect(container.textContent).not.toContain("Edit description");
});
test("description failure retains editor and draft", async () => {
  const save = mock(async () => false);
  await render(<TaskDescription description="Unsaved draft" canEdit busy={false} onSave={save} />);
  await click("Edit description");
  const field = container.querySelector("textarea")!;
  await act(async () => {
    field.value = "Changed draft";
    field.dispatchEvent(new window.Event("input", { bubbles: true }));
    await flush();
  });
  await click("Save description");
  expect(container.querySelector("textarea")?.getAttribute("data-draft")).toBe("Changed draft");
  expect(save).toHaveBeenCalledWith("Changed draft");
});
test("hidden chat count and primary unlink restriction", async () => {
  await render(<TaskLinks detail={detail} canEdit reload={async () => {}} />);
  expect(container.textContent).toContain("Linked chats · 3");
  await click("Linked chats · 3");
  expect(container.textContent).toContain("+2 chats you can't open");
  expect(container.textContent).not.toContain("Unlink");
  expect(container.querySelectorAll("a").length).toBe(1);
});
test("linked chats name the chat you are in", async () => {
  const related = { ...detail.chats[0]!, id: "related", chatId: "side", role: "related" as const, title: "Side" };
  await render(
    <TaskLinks
      detail={{ ...detail, chats: [...detail.chats, related] }}
      canEdit
      reload={async () => {}}
      currentChatId="chat"
    />,
  );
  await click("Linked chats · 4");
  expect(container.textContent).toContain("This chat (main)");
  expect(container.textContent).not.toContain("Primary conversation");
  expect(container.textContent).toContain("Side");
  await act(async () => root?.unmount());
  await render(
    <TaskLinks
      detail={{ ...detail, chats: [...detail.chats, related] }}
      canEdit
      reload={async () => {}}
      currentChatId="side"
    />,
  );
  await click("Linked chats · 4");
  expect(container.textContent).toContain("This chat");
  expect(container.textContent).not.toContain("This chat (main)");
  expect(container.textContent).toContain("Primary conversation · Primary");
});
test("task chip reads stage, Task and assignee, and opens the task editor", async () => {
  get.mockImplementationOnce(async () => ({
    ...detail,
    workItem: {
      ...item,
      stage: "needs_review",
      assigneeKind: "person",
      assigneeUserId: "daria",
      agentProvider: null,
    },
  }));
  await render(<TaskChip chatId="chat" />);
  const chip = container.querySelector("button")!;
  expect(chip.textContent).toBe("Needs review· Task ·Daria");
  expect(chip.getAttribute("aria-label")).toBe("Task: Needs review, Daria. Open task details");
  expect(container.querySelector("[data-avatar=Daria]")).not.toBeNull();
  expect(container.querySelector("[role=dialog]")).toBeNull();
  await act(async () => {
    chip.click();
    await flush();
  });
  const editor = container.querySelector("[role=dialog]");
  expect(editor?.querySelector("[aria-label='Task stage']")).not.toBeNull();
  expect(editor?.textContent).toContain("Launch");
  expect(editor?.textContent).toContain("Linked chats · 3");
});
test("an open chip follows the turn ending without a reload (#5115)", async () => {
  get.mockImplementationOnce(async () => ({ ...detail, workItem: { ...item, stage: "in_progress" } }));
  await render(<TaskChip chatId="chat" />);
  const chip = () => container.querySelector("button")!;
  expect(chip().textContent).toStartWith("In progress");
  // The worker settles the turn, then hints this item's change over the user event stream.
  get.mockImplementationOnce(async () => ({ ...detail, workItem: { ...item, stage: "needs_review", version: 2 } }));
  await act(async () => {
    const hint = new window.Event("studio:work-item-changed");
    Object.assign(hint, { detail: { workItemId: item.id, operation: "updated" } });
    window.dispatchEvent(hint);
    await new Promise((resolve) => setTimeout(resolve, 280));
    await flush();
  });
  expect(chip().textContent).toStartWith("Needs review");
});
test("an unsent Talent brief's chip and editor say the brief's status, not the chat's stage (#5104)", async () => {
  get.mockImplementationOnce(async () => ({
    ...detail,
    workItem: { ...item, stage: "in_progress", assigneeKind: "match", assigneeUserId: null, agentProvider: null },
  }));
  await render(<TaskChip chatId="chat" briefStatus={{ label: "Ready to approve", tone: "needs_you" }} />);
  const chip = container.querySelector("button")!;
  expect(chip.textContent).toBe("Ready to approve· Task ·Expert");
  expect(chip.getAttribute("aria-label")).toBe("Task: Ready to approve, Expert. Open task details");
  expect(chip.querySelector(".bg-warning")).not.toBeNull();
  expect(chip.textContent).not.toContain("In progress");
  await act(async () => {
    chip.click();
    await flush();
  });
  const editor = container.querySelector("[role=dialog]")!;
  // Nothing to move before the brief is sent: the stage picker gives way to the brief's status.
  expect(editor.querySelector("[aria-label='Task stage']")).toBeNull();
  expect(editor.textContent).toContain("Brief status: Ready to approve");
  expect(editor.textContent).not.toContain("In progress");
});
test("a sent brief's chip follows the task's stage again", async () => {
  get.mockImplementationOnce(async () => ({
    ...detail,
    workItem: { ...item, stage: "in_progress", assigneeKind: "talent", assigneeUserId: null, agentProvider: null },
  }));
  await render(<TaskChip chatId="chat" briefStatus={null} />);
  expect(container.querySelector("button")!.textContent).toBe("In progress· Task ·Expert");
});
test("an unassigned task chip names no one in words only, with no placeholder avatar", async () => {
  get.mockImplementationOnce(async () => ({
    ...detail,
    workItem: { ...item, assigneeKind: null, assigneeUserId: null, agentProvider: null },
  }));
  await render(<TaskChip chatId="chat" />);
  const chip = container.querySelector("button")!;
  expect(chip.textContent).toBe("To do· Task ·Unassigned");
  expect(chip.querySelector("[data-avatar]")).toBeNull();
  expect(chip.querySelector("svg")).toBeNull();
});
test("task chip opens a drawer on a phone and names an agent assignee", async () => {
  mobile = true;
  await render(<TaskChip chatId="chat" compact />);
  const chip = container.querySelector("button")!;
  expect(chip.textContent).toBe("Task");
  expect(chip.getAttribute("aria-label")).toBe("Task: To do, Codex. Open task details");
  await click("Task");
  expect(container.querySelector("[role=dialog]")?.textContent).toContain("Launch");
});
test("task chip renders nothing with chat v1 off or for an untracked chat", async () => {
  chatV1 = false;
  await render(<TaskChip chatId="chat" />);
  expect(container.innerHTML).toBe("");
  expect(forChat).not.toHaveBeenCalled();
  await act(async () => root?.unmount());
  chatV1 = true;
  forChat.mockImplementationOnce(async () => null as never);
  await render(<TaskChip chatId="untracked" />);
  expect(container.innerHTML).toBe("");
});
test("a chat's header shows its session state only; the task's own status is a menu row, never a second chip", async () => {
  const status = (busy: boolean) => ({
    origin: null,
    display: { isBusy: busy, label: "Working", status: busy ? "running" : "idle", isComposerDisabled: false },
    overrideLabel: null,
    assignedDone: false,
  });
  await render(<AgentChatStatus status={status(false)} />);
  expect(container.textContent).toBe("Active");
  expect(container.textContent).not.toContain("To do");
  expect(container.textContent).not.toContain("Task");
});
const headerStatus = {
  origin: null,
  display: { isBusy: false, label: "Idle", status: "idle", isComposerDisabled: false },
  overrideLabel: null,
  assignedDone: null,
} as any;
const header = (taskId: string) => (
  <AgentConversationHeader
    embedded={false}
    taskId={taskId}
    shownTitle="Launch"
    title="Launch"
    canEdit={false}
    onRename={async () => {}}
    renameRequest={undefined}
    project={{ kind: "none" }}
    status={headerStatus}
    launcher={null}
    actions={<button type="button">Share</button>}
  />
);
test("a desktop chat header draws no task chip: the status waits in the More menu", async () => {
  await render(header("chat"));
  const row = container.querySelector("header")!;
  const [titleGroup, actions] = Array.from(row.children) as HTMLElement[];
  expect(titleGroup!.querySelector("button")).toBeNull();
  expect(titleGroup!.textContent).not.toContain("Task");
  expect(actions!.className.split(" ")).toContain("shrink-0");
  // The session badge still reads beside the name.
  expect(titleGroup!.textContent).toContain("Active");
});
test("a tracked chat's More menu rows: a status choice that saves, and Untrack with its confirmation", async () => {
  let rows: ChatMenuItem[] = [];
  let dialog: React.ReactNode = null;
  function Harness() {
    const menu = useTaskMenuItems("chat");
    rows = menu.items;
    dialog = menu.dialog;
    return <>{dialog}</>;
  }
  await render(<Harness />);
  expect(rows.map((row) => row.key)).toEqual(["task-status", "task-assign", "task-untrack"]);
  const status = rows[0]!;
  expect(status.label).toBe("Status: To do");
  expect(status.submenu?.options.map((option) => option.label)).toEqual([
    "To do",
    "In progress",
    "Needs review",
    "Blocked",
    "On hold",
    "Done",
  ]);
  await act(async () => {
    status.submenu?.onChange("blocked");
    await flush();
  });
  expect(patch).toHaveBeenCalledTimes(1);
  expect((patch.mock.calls[0] as unknown[])[1]).toMatchObject({ stage: "blocked" });
  // Picking the stage it already has saves nothing.
  patch.mockClear();
  await act(async () => {
    status.submenu?.onChange("todo");
    await flush();
  });
  expect(patch).not.toHaveBeenCalled();
  expect(container.querySelector("[role=alertdialog]")).toBeNull();
  // Who the task is assigned to: one row that opens the picker once the menu has closed.
  const assign = rows[1]!;
  expect(assign.label).toBe("Assign to: Agent");
  expect(assign.afterClose).toBe(true);
  expect(assign.disabled).toBe(false);
  await act(async () => {
    rows[2]!.onSelect();
    await flush();
  });
  expect(container.querySelector("[role=alertdialog]")?.textContent).toContain("The chat stays in Recents");
});
test("the More menu's task rows: none for an untracked chat or chat v1 off, no Untrack for a person's task or a viewer", async () => {
  const keys = async () => {
    let rows: ChatMenuItem[] = [];
    function Harness() {
      rows = useTaskMenuItems("chat").items;
      return null;
    }
    await render(<Harness />);
    const found = rows.map((row) => row.key);
    await act(async () => root?.unmount());
    container?.remove();
    return found;
  };
  chatV1 = false;
  expect(await keys()).toEqual([]);
  chatV1 = true;
  get.mockImplementationOnce(async () => ({ ...detail, workItem: { ...item, assigneeKind: "person" as const } }));
  expect(await keys()).toEqual(["task-status", "task-assign"]);
  canEdit = false;
  expect(await keys()).toEqual(["task-status", "task-assign"]);
});
test("a header with no task chip keeps its flag-off row", async () => {
  chatV1 = false;
  await render(header("chat"));
  const row = container.querySelector("header")!;
  // The row measures itself only under a finger (a media-gated container), never on a desktop.
  expect(row.className).toBe(
    "relative flex min-h-14 shrink-0 items-center justify-between gap-3 px-4 py-2 not-phone:pointer-coarse:@container/chat-header",
  );
  expect((row.children[0] as HTMLElement).className).toBe("flex min-w-0 flex-1 items-center gap-3");
  expect(row.querySelector("button")?.textContent).toBe("Share");
});
test("409 reload and toast", async () => {
  function Harness() {
    const s = useTaskHeader("chat");
    return (
      <>
        <button onClick={() => void s.patch({ title: "Edited" })}>{s.detail ? "Patch" : "Loading"}</button>
        <button onClick={s.acknowledgeConflict}>Acknowledge</button>
      </>
    );
  }
  await render(<Harness />);
  await click("Patch");
  expect(get).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalledWith("This task changed. Compare the latest values before overwriting.");
  await click("Patch");
  expect(patch).toHaveBeenCalledTimes(1);
  await click("Acknowledge");
  await click("Patch");
  expect(patch).toHaveBeenCalledTimes(2);
});
test("shared mounts debounce matching hints and ignore other task IDs", async () => {
  function Harness() {
    useTaskHeader("chat");
    return null;
  }
  await render(
    <>
      <Harness />
      <Harness />
      <Harness />
    </>,
  );
  expect(get).toHaveBeenCalledTimes(1);
  await act(async () => {
    window.dispatchEvent(new window.Event("studio:work-item-changed"));
    await flush();
    window.dispatchEvent(new window.Event("studio:work-item-changed"));
    await flush();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 280));
    await flush();
  });
  expect(get).toHaveBeenCalledTimes(2);
  await act(async () => {
    const event = new window.Event("studio:work-item-changed");
    Object.assign(event, { detail: { workItemId: "other" } });
    window.dispatchEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 280));
    await flush();
  });
  expect(get).toHaveBeenCalledTimes(2);
});
test("reload during a pending read fetches the newer header before resolving", async () => {
  let resolveOlder: ((value: WorkItemDetail) => void) | undefined;
  let reloadFinished = false;
  get.mockImplementationOnce(
    () =>
      new Promise<WorkItemDetail>((resolve) => {
        resolveOlder = resolve;
      }),
  );
  get.mockImplementationOnce(async () => ({
    ...detail,
    workItem: { ...item, title: "Launch revised", version: 2 },
  }));
  function ReloadControl() {
    const state = useTaskHeader("chat");
    return (
      <button
        type="button"
        onClick={() =>
          void state.reload().then(() => {
            reloadFinished = true;
          })
        }
      >
        Reload
      </button>
    );
  }
  await render(
    <>
      <TaskDetails chatId="chat" />
      <ReloadControl />
    </>,
  );
  expect(get).toHaveBeenCalledTimes(1);
  await click("Reload");
  expect(reloadFinished).toBe(false);
  expect(get).toHaveBeenCalledTimes(1);
  await act(async () => {
    if (!resolveOlder) throw Error("Expected the initial read to be pending");
    resolveOlder(detail);
    await flush();
  });
  expect(get).toHaveBeenCalledTimes(2);
  expect(reloadFinished).toBe(true);
  expect(container.textContent).toContain("Launch revised");
  expect(Array.from(container.querySelectorAll("button")).some((button) => button.textContent === "Launch")).toBe(
    false,
  );
});
test("empty state preserves existing children and composer", async () => {
  await render(
    <TaskStartSlot chatId="chat">
      <div>Existing transcript</div>
      <textarea aria-label="Existing composer" />
    </TaskStartSlot>,
  );
  expect(container.textContent).toContain("Existing transcript");
  expect(container.querySelector('[aria-label="Existing composer"]')).not.toBeNull();
  expect(container.textContent).toContain("Start chat");
});
test("Start retries saved task", async () => {
  start.mockImplementationOnce(async () => {
    throw Error("offline");
  });
  const onStarted = mock(async () => {});
  await render(<StartChatEmptyState item={item} canEdit onStarted={onStarted} />);
  await click("Start chat");
  expect(error).toHaveBeenCalledWith("Couldn't start chat. Your task is saved; try again.");
  expect(navigate).not.toHaveBeenCalled();
  await click("Start chat");
  expect(start).toHaveBeenCalledTimes(2);
  expect(onStarted).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledWith("/tasks/started");
});
test("access failure clears the previous private snapshot", async () => {
  function Harness() {
    const state = useTaskHeader("chat");
    return <span>{state.detail?.workItem.title ?? "Hidden"}</span>;
  }
  await render(<Harness />);
  expect(container.textContent).toBe("Launch");
  get.mockImplementationOnce(async () => {
    throw new Error("Forbidden");
  });
  await act(async () => {
    window.dispatchEvent(new window.Event("studio:work-item-changed"));
    await new Promise((resolve) => setTimeout(resolve, 280));
    await flush();
  });
  expect(container.textContent).toBe("Hidden");
});
test("same-user access generation discards the private cached header", async () => {
  function Harness() {
    const state = useTaskHeader("chat");
    return <span>{state.detail?.workItem.title ?? "Hidden"}</span>;
  }
  await render(<Harness />);
  expect(container.textContent).toBe("Launch");
  get.mockImplementationOnce(async () => {
    throw Error("Forbidden");
  });
  await act(async () => {
    accessGeneration++;
    root?.render(<Harness />);
    await flush();
  });
  expect(container.textContent).toBe("Hidden");
});
test("late previous-chat response cannot overwrite current chat", async () => {
  let resolveOld!: (value: WorkItemDetail) => void;
  get.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
  );
  function Harness({ chatId }: { chatId: string }) {
    const state = useTaskHeader(chatId);
    return <span>{state.detail?.workItem.title ?? "Hidden"}</span>;
  }
  await render(<Harness chatId="old" />);
  get.mockImplementationOnce(async () => ({ ...detail, workItem: { ...item, title: "Current chat" } }));
  await act(async () => {
    root?.render(<Harness chatId="new" />);
    await flush();
  });
  expect(container.textContent).toBe("Current chat");
  await act(async () => {
    resolveOld(detail);
    await flush();
  });
  expect(container.textContent).toBe("Current chat");
});
