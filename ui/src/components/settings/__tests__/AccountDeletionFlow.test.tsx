import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { parseHTML } from "linkedom";
import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import * as __uiActual from "../../ui";

installStoragePolyfills();

mock.module("@/components/ui", () => ({
  ...__uiActual,
  Avatar: ({ children }: { children?: ReactNode }) => <span data-slot="avatar">{children}</span>,
  AvatarFallback: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    asChild: _asChild,
    ...props
  }: { children?: ReactNode; asChild?: boolean } & Record<string, unknown>) => <button {...props}>{children}</button>,
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-slot="dialog-content" className={className}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <footer>{children}</footer>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <header>{children}</header>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Field: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  FieldError: ({ children }: { children?: ReactNode }) => <div role="alert">{children}</div>,
  FieldLabel: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Input: ({ onChange, ...props }: InputHTMLAttributes<HTMLInputElement>) => (
    <input {...props} onChange={onChange} onInput={onChange} />
  ),
  Textarea: (props: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...props} />,
}));

const authApi = await import("../../../api/auth");
const { useAuthStore } = await import("../../../stores/auth-store");
const { AccountDeletionSection } = await import("../AccountDeletionSection");
const { AccountDeletionPage } = await import("../AccountDeletionPage");
const { deletedLines } = await import("../account-deletion-lines");

// The page owns its own state and fetches its own preview, so the harness only has to route to it —
// the same two lines AccountSettingsPanel uses.
function AccountDeletionHarness({ onBusyChange }: { onBusyChange?: (busy: boolean) => void }) {
  const [reviewing, setReviewing] = useState(false);
  if (!reviewing) return createElement(AccountDeletionSection, { onReview: () => setReviewing(true) });
  return createElement(AccountDeletionPage, { onCancel: () => setReviewing(false), onBusyChange });
}

const preview: authApi.AccountDeletionPreview = {
  previewId: "00000000-0000-4000-8000-000000000001",
  expiresAt: "2026-09-01T00:00:00.000Z",
  canConfirm: true,
  blockingMessage: null,
  deletedForever: {
    projects: [{ name: "Personal launch" }, { name: "Private redesign" }],
    privateChatCount: 3,
    fileCount: 4,
    artifactCount: 2,
    videoCount: 1,
    videoAssetCount: 2,
    videoCommentCount: 3,
    videoJobCount: 4,
    publishedCopyCount: 1,
    commentCount: 5,
    showcaseCount: 1,
  },
  staysWithYourTeam: {
    projects: [{ name: "Shared campaign" }],
    explanation: "Their chats, files, artifacts, and results stay available to your teammates.",
  },
};

let root: Root | null = null;

function setupDom(): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLInputElement: window.HTMLInputElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  return container as unknown as HTMLElement;
}

function button(container: HTMLElement, label: string): HTMLButtonElement {
  const match = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  if (!match) throw new Error(`missing button: ${label}`);
  return match as HTMLButtonElement;
}

function inputValue(input: HTMLInputElement, value: string) {
  act(() => {
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

describe("deletedLines", () => {
  it("lists project names then only non-zero counters, and nothing when the account is empty", () => {
    expect(deletedLines(preview.deletedForever)).toEqual([
      "Personal launch",
      "Private redesign",
      "3 private chats",
      "4 files",
      "2 artifacts",
      "1 published copies",
      "5 comments",
      "1 showcase items",
      "1 videos",
      "2 video assets",
      "3 video comments",
      "4 video jobs",
    ]);
    expect(
      deletedLines({
        projects: [],
        privateChatCount: 0,
        fileCount: 7,
        artifactCount: 0,
        videoCount: 0,
        videoAssetCount: 0,
        videoCommentCount: 0,
        videoJobCount: 0,
        publishedCopyCount: 0,
        commentCount: 0,
        showcaseCount: 0,
      }),
    ).toEqual(["7 files"]);
    expect(
      deletedLines({
        ...preview.deletedForever,
        projects: [],
        privateChatCount: 0,
        fileCount: 0,
        artifactCount: 0,
        videoCount: 0,
        videoAssetCount: 0,
        videoCommentCount: 0,
        videoJobCount: 0,
        publishedCopyCount: 0,
        commentCount: 0,
        showcaseCount: 0,
      }),
    ).toEqual([]);
  });
});

describe("AccountDeletionFlow", () => {
  beforeEach(() => {
    useAuthStore.setState({ isImpersonating: false });
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    mock.restore();
  });

  afterAll(() => mock.restore());

  it("shows exact deleted project names and the retained count, requires a password, and Cancel confirms nothing", async () => {
    const load = spyOn(authApi, "createAccountDeletionPreviewApi").mockResolvedValue(preview);
    const deleteAccount = mock(async () => ({ accepted: true as const }));
    useAuthStore.setState({ deleteAccount });
    const container = setupDom();
    await act(async () => root?.render(<AccountDeletionHarness />));

    await act(async () => {
      button(container, "Delete").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Personal launch");
    expect(container.textContent).toContain("Private redesign");
    expect(container.textContent).toContain("Stays with your team (1)");
    expect(container.textContent).toContain("3 private chats");
    expect(container.textContent).toContain("1 videos");
    expect(container.textContent).toContain("2 video assets");
    expect(container.textContent).toContain("3 video comments");
    expect(container.textContent).toContain("4 video jobs");
    expect(container.textContent).toContain("Former teammate");
    expect(button(container, "Delete account").disabled).toBe(true);

    await act(async () => button(container, "Cancel").click());
    expect(deleteAccount).not.toHaveBeenCalled();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    load.mockRestore();
  });

  it("submits only the opaque preview plus password and replaces a drifted preview", async () => {
    const fresh = {
      ...preview,
      previewId: "00000000-0000-4000-8000-000000000002",
      deletedForever: { ...preview.deletedForever, projects: [{ name: "Renamed personal launch" }] },
    };
    spyOn(authApi, "createAccountDeletionPreviewApi").mockResolvedValue(preview);
    const deleteAccount = mock(async () => ({
      accepted: false as const,
      failure: { code: "inventory_changed", message: "Review the refreshed list.", freshPreview: fresh },
    }));
    useAuthStore.setState({ deleteAccount });
    const container = setupDom();
    await act(async () => root?.render(<AccountDeletionHarness />));
    await act(async () => {
      button(container, "Delete").click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const input = container.querySelector("#account-deletion-password") as HTMLInputElement;
    inputValue(input, "current-password");
    expect(button(container, "Delete account").disabled).toBe(false);
    await act(async () => {
      button(container, "Delete account").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(deleteAccount).toHaveBeenCalledWith(preview.previewId, "current-password");
    expect(container.textContent).toContain("Renamed personal launch");
    expect(container.textContent).toContain("Review the refreshed list.");
    expect((container.querySelector("#account-deletion-password") as HTMLInputElement).value).toBe("");
  });

  it("hides zero counters, keeps the retention notice, and shows both a blocking reason and an error", async () => {
    const empty: authApi.AccountDeletionPreview = {
      ...preview,
      canConfirm: false,
      blockingMessage: "Transfer team ownership before deleting your account.",
      deletedForever: {
        projects: [],
        privateChatCount: 0,
        fileCount: 0,
        artifactCount: 0,
        videoCount: 0,
        videoAssetCount: 0,
        videoCommentCount: 0,
        videoJobCount: 0,
        publishedCopyCount: 0,
        commentCount: 0,
        showcaseCount: 0,
      },
      staysWithYourTeam: { projects: [], explanation: "Unused when nothing is retained." },
    };
    const load = spyOn(authApi, "createAccountDeletionPreviewApi").mockResolvedValue(empty);
    useAuthStore.setState({ deleteAccount: mock(async () => ({ accepted: true as const })) });
    const container = setupDom();
    await act(async () => root?.render(<AccountDeletionHarness />));
    await act(async () => {
      button(container, "Delete").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).not.toContain("0 ");
    expect(container.textContent).not.toContain("Unused when nothing is retained.");
    expect(container.textContent).toContain("No personal projects or files to delete.");
    expect(container.textContent).toContain("Former teammate");
    expect(container.textContent).toContain("Transfer team ownership before deleting your account.");
    // Deletion is a step inside the panel, never a modal stacked over it — the shape §108 fixed
    // by removing layout overrides is now guaranteed by there being no dialog at all.
    expect(container.querySelector('[data-slot="dialog-content"]')).toBeNull();
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(0);
    expect(button(container, "Delete account").disabled).toBe(true);
    load.mockRestore();
  });
  it("offers a retry when the preview cannot be loaded, and surfaces a rejected confirmation", async () => {
    const load = spyOn(authApi, "createAccountDeletionPreviewApi").mockRejectedValueOnce(new Error("offline"));
    const container = setupDom();
    await act(async () => root?.render(<AccountDeletionHarness />));
    await act(async () => button(container, "Delete").click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(container.textContent).toContain("Couldn't load your deletion preview");
    expect(button(container, "Delete account").disabled).toBe(true);

    load.mockResolvedValue(preview);
    await act(async () => button(container, "Try again").click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(container.textContent).toContain("Deleted forever");

    const deleteAccount = mock(async () => ({
      accepted: false as const,
      failure: { code: "invalid_password", message: "That password is incorrect." },
    }));
    useAuthStore.setState({ deleteAccount });
    const password = container.querySelector<HTMLInputElement>("#account-deletion-password");
    if (!password) throw new Error("missing password field");
    inputValue(password, "wrong-password");
    await act(async () => button(container, "Delete account").click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // A rejected confirmation keeps the user on the step with the reason visible.
    expect(container.textContent).toContain("That password is incorrect.");
    expect(container.textContent).toContain("Deleted forever");
    load.mockRestore();
  });

  it("states that deletion is permanent where a sighted user can read it", async () => {
    const load = spyOn(authApi, "createAccountDeletionPreviewApi").mockResolvedValue(preview);
    const container = setupDom();
    await act(async () => root?.render(<AccountDeletionHarness />));
    await act(async () => button(container, "Delete").click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The header description is sr-only in the desktop host, so the step must say it in the body.
    expect(container.textContent).toContain("Deleting your account is permanent");
    load.mockRestore();
  });
  it("forgets the typed password when the step is left and re-entered", async () => {
    const load = spyOn(authApi, "createAccountDeletionPreviewApi").mockResolvedValue(preview);
    const container = setupDom();
    await act(async () => root?.render(<AccountDeletionHarness />));
    await act(async () => button(container, "Delete").click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const first = container.querySelector<HTMLInputElement>("#account-deletion-password");
    if (!first) throw new Error("missing password field");
    inputValue(first, "hunter2");
    expect(container.querySelector<HTMLInputElement>("#account-deletion-password")?.value).toBe("hunter2");

    await act(async () => button(container, "Cancel").click());
    await act(async () => button(container, "Delete").click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // The step owns its own state, so leaving it must discard the credential rather than leave it
    // resident in a panel that outlives the step.
    expect(container.querySelector<HTMLInputElement>("#account-deletion-password")?.value).toBe("");
    load.mockRestore();
  });

  it("reports an in-flight confirmation as busy so the host can block dismissal", async () => {
    const load = spyOn(authApi, "createAccountDeletionPreviewApi").mockResolvedValue(preview);
    let releaseConfirm: (() => void) | null = null;
    const deleteAccount = mock(
      () =>
        new Promise<{ accepted: true }>((resolve) => {
          releaseConfirm = () => resolve({ accepted: true as const });
        }),
    );
    useAuthStore.setState({ deleteAccount });
    const busy: boolean[] = [];
    const container = setupDom();
    await act(async () => root?.render(<AccountDeletionHarness onBusyChange={(next: boolean) => busy.push(next)} />));
    await act(async () => button(container, "Delete").click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    // Loading the preview must NOT report busy: on the mobile route the back control is the only exit.
    expect(busy).not.toContain(true);
    // …and Cancel stays live for the same reason, so a slow preview cannot trap the user.
    expect(button(container, "Cancel").disabled).toBe(false);

    const password = container.querySelector<HTMLInputElement>("#account-deletion-password");
    if (!password) throw new Error("missing password field");
    inputValue(password, "correct-horse");
    await act(async () => button(container, "Delete account").click());

    expect(busy).toContain(true);
    await act(async () => {
      releaseConfirm?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    load.mockRestore();
  });
});
