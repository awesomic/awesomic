import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AuthUser } from "../../../api/auth";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";

// Keep the globals this file replaces and put them back afterwards, so a
// neighbour that branches on `window` or storage sees the run's own values.
const GLOBAL_NAMES = ["window", "document", "HTMLElement", "localStorage", "sessionStorage"] as const;
const originalGlobals = GLOBAL_NAMES.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
installStoragePolyfills();

const { useAgentDraftStore } = await import("../../../stores/agent-draft-store");
const { useAuthStore } = await import("../../../stores/auth-store");
const { cacheUser, handoffDraftsToIncomingAccount } = await import("../../../stores/auth-session-state");
const { createPromptDocument } = await import("../prompt-document");
const { useComposerDraft } = await import("../use-composer-draft");
const { useComposerAttachmentKey } = await import("../use-prompt-attachments");
const { useComposerAttachmentDraftsStore } = await import("../../../stores/composer-attachment-drafts-store");
type ComposerDraft = ReturnType<typeof useComposerDraft>;

function authUser(id: string): AuthUser {
  return {
    id,
    email: `${id}@example.test`,
    name: id,
    role: "user",
    avatarUrl: null,
    teamId: null,
    teamName: null,
    teamRole: null,
  };
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let composer: ComposerDraft | null = null;

function Harness({ taskId }: { taskId: string | undefined }) {
  // As the chat composer does: the chat's attachment key, or a private one before it has a chat.
  composer = useComposerDraft(taskId, undefined, useComposerAttachmentKey(taskId));
  return null;
}

async function mount(taskId: string | undefined): Promise<(next: string | undefined) => Promise<void>> {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
  const container = window.document.getElementById("app");
  if (!container) throw new Error("missing app");
  root = createRoot(container);
  await act(async () => root?.render(<Harness taskId={taskId} />));
  return async (next) => act(async () => root?.render(<Harness taskId={next} />));
}

const text = () => composer?.promptDocument.text ?? "";
const type = (value: string) => act(() => composer?.setPromptDocument(createPromptDocument(value)));

describe("useComposerDraft", () => {
  beforeEach(() => {
    useAgentDraftStore.setState({ draftByTask: {} });
    useAuthStore.setState({ user: null, token: null });
    globalThis.localStorage.clear();
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    composer = null;
  });

  afterAll(() => {
    for (const [name, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  });

  test("restores the chat's stored draft on mount and writes every edit back", async () => {
    useAgentDraftStore.getState().setDraft("chat-a", "left over from before the reload");
    await mount("chat-a");
    expect(text()).toBe("left over from before the reload");

    await type("edited after the reload");
    expect(useAgentDraftStore.getState().readDraft("chat-a")).toBe("edited after the reload");
  });

  // The composer stays mounted across chats; carrying one chat's text into a chat
  // with no draft would then save it under the wrong chat on the next keystroke.
  test("switching to a chat with no draft empties the composer and leaves both drafts where they belong", async () => {
    const switchTo = await mount("chat-a");
    await type("private to chat A");

    await switchTo("chat-b");
    expect(text()).toBe("");
    await type("about chat B");

    expect(useAgentDraftStore.getState().readDraft("chat-a")).toBe("private to chat A");
    expect(useAgentDraftStore.getState().readDraft("chat-b")).toBe("about chat B");

    await switchTo("chat-a");
    expect(text()).toBe("private to chat A");
  });

  test("clearing the composer, as a send does, retires the chat's draft", async () => {
    await mount("chat-a");
    await type("sent in a moment");
    await type("");
    expect(useAgentDraftStore.getState().readDraft("chat-a")).toBe("");
    expect(useAgentDraftStore.getState().draftByTask).toEqual({});
  });

  test("text typed before the chat id arrives is kept and filed under that chat", async () => {
    const switchTo = await mount(undefined);
    await type("typed while the chat was loading");

    await switchTo("chat-a");
    expect(text()).toBe("typed while the chat was loading");
    expect(useAgentDraftStore.getState().readDraft("chat-a")).toBe("typed while the chat was loading");
  });

  test("text typed before the chat id arrives wins over that chat's older saved draft", async () => {
    useAgentDraftStore.getState().setDraft("chat-a", "older saved draft");
    const switchTo = await mount(undefined);
    await type("newer text typed while loading");

    await switchTo("chat-a");
    expect(text()).toBe("newer text typed while loading");
    expect(useAgentDraftStore.getState().readDraft("chat-a")).toBe("newer text typed while loading");
  });

  // Mentions live with the draft: stored as wire tokens, read back as `@Name` plus picks.
  test("a picked mention is saved as its token and comes back as a real tag after a reload", async () => {
    const ann = { kind: "person", id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", name: "Ann" } as const;
    await mount("chat-a");
    await type("ask @Ann");
    await act(() => composer?.setMentions([ann]));
    expect(useAgentDraftStore.getState().readDraft("chat-a")).toBe(`ask [@Ann](/u/${ann.id})`);

    await act(async () => root?.unmount());
    await mount("chat-a");
    expect(text()).toBe("ask @Ann");
    expect(composer?.mentions).toEqual([ann]);
  });

  test("switching chats swaps the mentions with the draft, so a tag never leaks into another chat", async () => {
    const ann = { kind: "person", id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", name: "Ann" } as const;
    const switchTo = await mount("chat-a");
    await type("ask @Ann");
    await act(() => composer?.setMentions([ann]));

    await switchTo("chat-b");
    expect(text()).toBe("");
    expect(composer?.mentions).toEqual([]);
    await type("@Ann typed here is plain text");
    expect(useAgentDraftStore.getState().readDraft("chat-b")).toBe("@Ann typed here is plain text");

    await switchTo("chat-a");
    expect(text()).toBe("ask @Ann");
    expect(composer?.mentions).toEqual([ann]);
  });

  test("an empty composer still restores the chat's saved draft once the chat id arrives", async () => {
    useAgentDraftStore.getState().setDraft("chat-a", "saved draft");
    const switchTo = await mount(undefined);

    await switchTo("chat-a");
    expect(text()).toBe("saved draft");
  });

  // The account behind a tab can change while the composer stays mounted:
  // another tab can start an impersonation and this tab adopts it without a
  // navigation. The draft on screen then belongs to the account that left.
  test("a tab that adopts an impersonation drops the admin's draft and keeps the client's", async () => {
    const admin = authUser("admin-id");
    const client = authUser("client-id");
    cacheUser(admin);
    useAuthStore.setState({ user: admin, token: "admin-token" });
    useAgentDraftStore.getState().setDraft("chat-a", "the admin's words");
    await mount("chat-a");
    expect(text()).toBe("the admin's words");

    // Another tab starts the impersonation: the drafts are handed over to the
    // client and this tab adopts the client's session without a navigation.
    await act(async () => {
      handoffDraftsToIncomingAccount(admin.id, client.id);
      cacheUser(client);
      useAuthStore.setState({ user: client, token: "client-token" });
    });

    // The admin's words are gone: they belong to the account that left.
    expect(text()).toBe("");

    // The next edit is the client's own, and it is saved as the client's.
    await type("the client's words");
    expect(useAgentDraftStore.getState().readDraft("chat-a")).toBe("the client's words");
  });

  // The switch-back replaces the account behind the tab in two steps: the
  // client's identity is retired first, and the admin's comes back after the
  // server has answered. Between the two, the ownership check denies the read.
  test("the switch-back does not retire the admin's chat draft the handoff just restored", async () => {
    const admin = authUser("admin-id");
    const client = authUser("client-id");

    // The admin's chat draft, and the handoff that parks it while the client
    // is signed in.
    cacheUser(admin);
    useAuthStore.setState({ user: admin, token: "admin-token" });
    useAgentDraftStore.getState().setDraft("chat-a", "the admin's chat words");
    await mount("chat-a");
    expect(text()).toBe("the admin's chat words");
    handoffDraftsToIncomingAccount(admin.id, client.id);
    cacheUser(client);
    await act(async () => {
      useAuthStore.setState({ user: client, token: "client-token" });
    });
    expect(text()).toBe("");

    // The switch-back: the client's drafts park, the admin's come back.
    handoffDraftsToIncomingAccount(client.id, admin.id);
    await act(async () => {
      useAuthStore.setState({ user: null, token: null });
    });
    // The admin's draft is still there: the read that was denied did not retire it.
    expect(useAgentDraftStore.getState().draftByTask["chat-a"]?.text).toBe("the admin's chat words");

    // The admin's identity comes back: the composer shows the admin's own draft.
    cacheUser(admin);
    await act(async () => {
      useAuthStore.setState({ user: admin, token: "admin-token" });
    });
    expect(text()).toBe("the admin's chat words");
  });

  test("a remounted composer puts the chat's kept attachments back where they were", async () => {
    useComposerAttachmentDraftsStore.setState({ entries: {} });
    useComposerAttachmentDraftsStore.getState().setDrafts("task:chat-a", [{ id: "pic", previewUrl: null }]);
    let keyed: ComposerDraft | null = null;
    function Keyed() {
      keyed = useComposerDraft("chat-a", undefined, "task:chat-a");
      return null;
    }
    await mount("chat-a");
    await act(async () => root?.render(<Keyed />));
    await act(() => keyed?.setPromptDocument(createPromptDocument("see this", [{ id: "pic", insertAt: 4 }])));

    await act(async () => root?.render(null));
    await act(async () => root?.render(<Keyed />));
    expect(keyed?.promptDocument).toEqual(createPromptDocument("see this", [{ id: "pic", insertAt: 4 }]));
    useComposerAttachmentDraftsStore.setState({ entries: {} });
  });
});
