// Runs in its own process in the per-file UI sweep because mock.module is
// process-global and must not pollute another UI test file.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { DOMParser as LinkedomDOMParser, parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const files = new Map<string, string>();
const writes: { path: string; html: string }[] = [];
let failNextWrite = false;
// The status the next write is refused with (403: no longer an editor, 404: the page is gone,
// 409: an agent turn is writing the project).
let refuseNextWrite: 403 | 404 | 409 | null = null;
// The next write lands, but its answer is lost (a dropped connection after the commit).
let loseNextAnswer = false;
// Files holds a different version: the next write lands on the page only.
let nextWriteWorkspaceOnly = false;
// Another writer's save landing between a save's read and its write.
let competingSave: (() => void) | null = null;
let competingSaveEveryTime = false;
// A slow file API: the save's reads wait here until the test lets them through.
let readsHeld: Promise<void> | null = null;
let releaseReads = () => {};
const holdReads = () => {
  readsHeld = new Promise((resolve) => {
    releaseReads = () => {
      readsHeld = null;
      resolve();
    };
  });
};
// A slow save: writes wait here until the test lets them through.
let writesHeld: Promise<void> | null = null;
let releaseWrites = () => {};
const holdWrites = () => {
  writesHeld = new Promise((resolve) => {
    releaseWrites = () => {
      writesHeld = null;
      resolve();
    };
  });
};
class FileChangedConflict extends Error {}
class RefusedWrite extends Error {
  constructor(readonly status: 403 | 404 | 409) {
    super(`refused ${status}`);
  }
}
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
type ToastAction = { label: string; onClick: () => void };
const warnings: string[] = [];
const errors: { message: string; action?: ToastAction }[] = [];

mock.module("@/api/cwd-files", () => ({
  readFile: async (_sessionId: string, path: string) => {
    if (readsHeld) await readsHeld;
    const text = files.get(path);
    if (text === undefined) throw new Error(`missing ${path}`);
    return { blob: new Blob([text], { type: "text/html" }), mimeType: "text/html" };
  },
  isCwdFileChangedConflict: (error: unknown) => error instanceof FileChangedConflict,
  isCwdFileAuthorizationFailure: (error: unknown) => error instanceof RefusedWrite && error.status === 403,
  isCwdFileMissing: (error: unknown) => error instanceof RefusedWrite && error.status === 404,
  isCwdFileEditInProgress: (error: unknown) => error instanceof RefusedWrite && error.status === 409,
  isWorkspaceOnlyWrite: (response: { persistence?: string }) => response.persistence === "workspace_only",
  writeFile: async (_sessionId: string, path: string, html: string, options: { ifMatch?: string } = {}) => {
    if (writesHeld) await writesHeld;
    if (failNextWrite) {
      failNextWrite = false;
      throw new Error("network");
    }
    if (refuseNextWrite !== null) {
      const status = refuseNextWrite;
      refuseNextWrite = null;
      throw new RefusedWrite(status);
    }
    if (competingSave) {
      competingSave();
      if (!competingSaveEveryTime) competingSave = null;
    }
    // The server writes only over the bytes the caller read.
    if (options.ifMatch !== undefined && options.ifMatch !== hashOf(files.get(path) ?? "")) {
      throw new FileChangedConflict("changed");
    }
    // A save takes a moment to land, like the real file API.
    await new Promise((r) => setTimeout(r, 15));
    writes.push({ path, html });
    files.set(path, html);
    if (loseNextAnswer) {
      loseNextAnswer = false;
      throw new Error("network");
    }
    if (nextWriteWorkspaceOnly) {
      nextWriteWorkspaceOnly = false;
      return { persistence: "workspace_only" };
    }
    return { persistence: "durable" };
  },
}));
mock.module("sonner", () => ({
  toast: {
    warning: (message: string) => warnings.push(message),
    error: (message: string, options?: { action?: ToastAction }) => errors.push({ message, action: options?.action }),
  },
}));

const { usePreviewEditPersistence } = await import("../use-preview-edit-persistence");
const { useEditStore } = await import("@/stores/edit-store");
const { useRenderedPreviewSourceStore } = await import("@/stores/rendered-preview-source-store");
const { usePreviewStore } = await import("@/stores/preview-store");
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const H1 = "body:nth-of-type(1)>h1:nth-of-type(1)";
const SECOND_P = "body:nth-of-type(1)>p:nth-of-type(2)";
const PAGE_A = "<html><head></head><body><h1>Page A</h1><p>One</p><p>Two</p></body></html>";
const PAGE_B = "<html><head></head><body><h1>Page B</h1></body></html>";

let root: Root;
// The agent session the chat shows; a scheduled run or a session reset changes it without a remount.
let paneSessionId = "session-1";
function Pane({ path, isHtml, ownerId }: { path: string | null; isHtml: boolean; ownerId: string }) {
  usePreviewEditPersistence(paneSessionId, path, isHtml, ownerId);
  return null;
}
// The same chat on screen twice (chat tab + its preview tab): two hook
// instances share the one global edit store.
function Harness({
  path,
  isHtml,
  otherPanePath,
  ownerGone = false,
}: {
  path: string | null;
  isHtml: boolean;
  otherPanePath?: string;
  ownerGone?: boolean;
}) {
  return (
    <>
      {!ownerGone && <Pane path={path} isHtml={isHtml} ownerId="owner-1" />}
      {otherPanePath !== undefined && <Pane path={otherPanePath} isHtml ownerId="owner-2" />}
    </>
  );
}
const render = (path: string | null, isHtml = true, otherPanePath?: string) =>
  act(async () =>
    root.render(<Harness path={path} isHtml={isHtml} {...(otherPanePath !== undefined ? { otherPanePath } : {})} />),
  );
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((r) => setTimeout(r, 20)));
};
const enter = async (path: string) => {
  await act(async () => useEditStore.getState().setEditMode(true, "task-1", path, "owner-1"));
  await settle();
};
// The preview document each page shows (its `data-preview-document` nonce), as
// the edit overlay reports it when the page announces itself.
const shown = new Map<string, string>();
const show = (path: string, nonce: string, source: string) => {
  shown.set(path, nonce);
  useRenderedPreviewSourceStore.getState().hold(nonce, source, path);
};
const color = (selector: string, value: string) =>
  act(async () => {
    const nonce = shown.get(useEditStore.getState().editedPath ?? "");
    if (nonce) useEditStore.getState().setEditDocument(nonce);
    useEditStore.getState().setEdit({ selector, property: "color", value, viewport: "desktop" });
  });
let refreshRequests = 0;

describe("usePreviewEditPersistence", () => {
  beforeEach(async () => {
    paneSessionId = "session-1";
    files.clear();
    files.set("a.html", PAGE_A);
    files.set("b.html", PAGE_B);
    writes.length = 0;
    warnings.length = 0;
    errors.length = 0;
    failNextWrite = false;
    refuseNextWrite = null;
    loseNextAnswer = false;
    nextWriteWorkspaceOnly = false;
    competingSave = null;
    competingSaveEveryTime = false;
    readsHeld = null;
    writesHeld = null;
    const { window, document } = parseHTML("<html><body><div id='root'></div></body></html>");
    globalThis.window = window as unknown as Window & typeof globalThis;
    globalThis.document = document as unknown as Document;
    globalThis.HTMLElement = window.HTMLElement as typeof HTMLElement;
    (globalThis as unknown as { DOMParser: unknown }).DOMParser = LinkedomDOMParser;
    root = createRoot(document.getElementById("root") as HTMLElement);
    useRenderedPreviewSourceStore.setState({ sources: {}, ended: {}, pages: {}, saving: {} });
    shown.clear();
    show("a.html", "doc-a", PAGE_A);
    show("b.html", "doc-b", PAGE_B);
    refreshRequests = 0;
    usePreviewStore.setState({ triggerRefresh: () => (refreshRequests += 1) });
    await render("a.html");
  });

  afterEach(async () => {
    await act(async () => useEditStore.getState().setEditMode(false));
    await act(async () => root.unmount());
  });

  test("saves edits to the page they were made on when the user moves to another page", async () => {
    await enter("a.html");
    await color(H1, "red");
    await render("b.html");
    await settle();
    expect(useEditStore.getState().editedPath).toBe("b.html");
    expect(useEditStore.getState().edits).toHaveLength(0);
    await color(H1, "green");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes.map((w) => w.path)).toEqual(["a.html", "b.html"]);
    expect(files.get("a.html")).toContain("color: red");
    expect(files.get("a.html")).not.toContain("color: green");
    expect(files.get("b.html")).toContain("color: green");
    expect(files.get("b.html")).not.toContain("color: red");
  });

  test("an image swap the page can no longer pin down is reported, never silently dropped", async () => {
    const IMG = "body:nth-of-type(1)>header:nth-of-type(1)>img:nth-of-type(1)";
    const withImage =
      '<html><head></head><body><header><img src="logo.png"></header><footer><p>Contact</p></footer></body></html>';
    files.set("a.html", withImage);
    show("a.html", "doc-a-img", withImage);
    await enter("a.html");
    await act(async () => {
      useEditStore.getState().setEditDocument("doc-a-img");
      const { editSession } = useEditStore.getState();
      useEditStore
        .getState()
        .setImageEdit({ selector: IMG, value: "somic-edits/new.png" }, "logo.png", "data:x", editSession);
    });
    // Meanwhile another writer adds the same picture to the footer: the edited
    // element is provably unchanged, so the edit is kept, but its src is no
    // longer unique, so the patch can't tell the two apart.
    const theirs = withImage.replace("<p>Contact</p>", '<p>Contact</p><img src="logo.png">');
    files.set("a.html", theirs);
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    expect(files.get("a.html")).toBe(theirs);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      "1 image replacement couldn't be saved on this page. Ask the agent in the chat to replace it.",
    ]);
  });

  test("dropping every style edit leaves another writer's editor block exactly as they saved it", async () => {
    const block = (rules: string) => `<style id="somic-edits">@media (min-width: 769px) { ${H1} { ${rules} } }</style>`;
    const withBlock = (rules: string) => PAGE_A.replace("<head></head>", `<head>${block(rules)}</head>`);
    const theirs = withBlock("font-size: 20px; font: 32px Arial;");
    const fontSize = (value: string) =>
      act(async () => {
        useEditStore.getState().setEditDocument("doc-a-styled");
        useEditStore.getState().setEdit({ selector: H1, property: "fontSize", value, viewport: "desktop" });
      });
    // Only a style edit, and it is dropped: nothing is written at all.
    files.set("a.html", withBlock("font-size: 20px;"));
    show("a.html", "doc-a-styled", withBlock("font-size: 20px;"));
    await enter("a.html");
    await fontSize("44px");
    files.set("a.html", theirs);
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    expect(files.get("a.html")).toBe(theirs);
    expect(warnings).toEqual(["This page changed while you were editing, so 1 of your changes wasn't saved."]);

    // With a text edit that is kept, the write carries their block verbatim.
    warnings.length = 0;
    files.set("a.html", withBlock("font-size: 20px;"));
    show("a.html", "doc-a-styled-2", withBlock("font-size: 20px;"));
    await act(async () => {
      useEditStore.getState().setEditMode(true, "task-1", "a.html", "owner-1");
    });
    await settle();
    await act(async () => {
      useEditStore.getState().setEditDocument("doc-a-styled-2");
      useEditStore.getState().setEdit({ selector: H1, property: "fontSize", value: "44px", viewport: "desktop" });
      useEditStore.getState().setTextEdit({ selector: SECOND_P, value: "Two, edited", originalText: "Two" });
    });
    files.set("a.html", theirs);
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.html).toContain(block("font-size: 20px; font: 32px Arial;"));
    expect(writes[0]?.html).toContain("<p>Two, edited</p>");
  });

  test("ends editing when the user moves to a file the editor can't edit", async () => {
    await enter("a.html");
    await color(H1, "red");
    await render("notes.md", false);
    await settle();
    expect(useEditStore.getState().editModeTaskId).toBeNull();
    expect(writes.map((w) => w.path)).toEqual(["a.html"]);
  });

  test("keeps the agent's change and only the edits whose element is still the same", async () => {
    await enter("a.html");
    await color(H1, "red");
    await color(SECOND_P, "blue");
    // Mid-session the agent rewrites the second paragraph: the blue edit was for "Two".
    files.set("a.html", PAGE_A.replace("<p>Two</p>", "<p>Two, revised</p>"));
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(1);
    expect(writes[0]?.html).toContain("<p>Two, revised</p>");
    expect(writes[0]?.html).toContain("color: red");
    expect(writes[0]?.html).not.toContain("color: blue");
    expect(warnings).toEqual(["This page changed while you were editing, so 1 of your changes wasn't saved."]);
  });

  test("never overwrites a save that lands between this save's read and its write", async () => {
    await enter("a.html");
    await color(H1, "red");
    const agentPage = PAGE_A.replace("<p>One</p>", "<p>One (agent)</p>");
    competingSave = () => files.set("a.html", agentPage);
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    // The first write was refused; the save read the agent's page again and kept both.
    expect(writes).toHaveLength(1);
    expect(files.get("a.html")).toContain("<p>One (agent)</p>");
    expect(files.get("a.html")).toContain("color: red");
    expect(errors).toHaveLength(0);
  });

  test("offers Retry, never an overwrite, when the page keeps changing under the save", async () => {
    await enter("a.html");
    await color(H1, "red");
    let version = 0;
    competingSaveEveryTime = true;
    competingSave = () => {
      version += 1;
      files.set("a.html", PAGE_A.replace("<p>One</p>", `<p>One (agent ${version})</p>`));
    };
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    expect(files.get("a.html")).not.toContain("color: red");
    expect(errors.map((e) => e.action?.label)).toEqual(["Retry"]);
    expect(errors[0]?.message).toBe("This page keeps changing, so your changes weren't saved yet.");
  });

  test("offers Retry when saving fails, and Retry saves the same edits", async () => {
    await enter("a.html");
    await color(H1, "red");
    failNextWrite = true;
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.action?.label).toBe("Retry");
    // The frame shows the unsaved edits: it reloads to the saved page, editable again.
    expect(refreshRequests).toBe(1);
    await act(async () => errors[0]?.action?.onClick());
    await settle();
    expect(writes.map((w) => w.path)).toEqual(["a.html"]);
    expect(writes[0]?.html).toContain("color: red");
  });

  test("says why, and offers no Retry, when the save can never succeed", async () => {
    for (const status of [403, 404] as const) {
      errors.length = 0;
      await enter("a.html");
      await color(H1, "red");
      refuseNextWrite = status;
      await act(async () => useEditStore.getState().setEditMode(false));
      await settle();
      expect(errors.map((e) => e.message)).toEqual([
        status === 403
          ? "You can't edit this page anymore, so your changes weren't saved."
          : "This page was moved or deleted, so your changes weren't saved.",
      ]);
      expect(errors[0]?.action).toBeUndefined();
      show("a.html", `doc-a-${status}`, files.get("a.html") ?? "");
    }
    expect(writes).toHaveLength(0);
  });

  test("asks to retry once the agent is done when an agent turn is writing the project", async () => {
    await enter("a.html");
    await color(H1, "red");
    refuseNextWrite = 409;
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    expect(errors.map((e) => ({ message: e.message, action: e.action?.label }))).toEqual([
      {
        message: "The agent is still working in this project. Retry when it's done to save your changes.",
        action: "Retry",
      },
    ]);
  });

  test("a Retry finds a save whose answer was lost already landed, and reports no lost changes", async () => {
    await enter("a.html");
    await color(H1, "red");
    loseNextAnswer = true;
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(1);
    expect(errors.map((e) => e.action?.label)).toEqual(["Retry"]);
    await act(async () => errors[0]?.action?.onClick());
    await settle();
    // The page already holds exactly these edits: no false "page changed" warning. The same
    // bytes go again so Files gets them too (the server takes an identical save as no new version).
    expect(writes).toHaveLength(2);
    expect(writes[1]?.html).toBe(writes[0]?.html);
    expect(files.get("a.html")).toContain("color: red");
    expect(warnings).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test("a Retry finds a rebased save whose answer was lost already landed, and reports no lost changes", async () => {
    await enter("a.html");
    await color(H1, "red");
    // The agent changed another element during the session, so the save rebases onto its page.
    files.set("a.html", PAGE_A.replace("<p>One</p>", "<p>One (agent)</p>"));
    loseNextAnswer = true;
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(1);
    expect(errors.map((e) => e.action?.label)).toEqual(["Retry"]);
    await act(async () => errors[0]?.action?.onClick());
    await settle();
    // The page holds exactly what that save sent: the same bytes again, no false "wasn't saved" warning.
    expect(writes).toHaveLength(2);
    expect(writes[1]?.html).toBe(writes[0]?.html);
    expect(files.get("a.html")).toContain("<p>One (agent)</p>");
    expect(files.get("a.html")).toContain("color: red");
    expect(warnings).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test("a Retry after a save whose answer was lost says so when Files kept a different version", async () => {
    await enter("a.html");
    await color(H1, "red");
    loseNextAnswer = true;
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    nextWriteWorkspaceOnly = true;
    await act(async () => errors[0]?.action?.onClick());
    await settle();
    expect(warnings).toEqual([
      "Your changes are saved on the page, but Files has a different version of it, so Files keeps that one.",
    ]);
  });

  test("saves a session once when the chat's agent session changes mid-edit", async () => {
    await enter("a.html");
    await color(H1, "red");
    paneSessionId = "session-2";
    await render("a.html");
    await settle();
    expect(writes).toHaveLength(1);
    expect(files.get("a.html")).toContain("color: red");
    expect(warnings).toEqual([]);
    expect(useEditStore.getState().editModeTaskId).toBeNull();
  });

  test("returning to a page before its save lands keeps both sessions' edits", async () => {
    await enter("a.html");
    await color(H1, "red");
    holdWrites();
    // Page to b.html and straight back, while a.html's save is still in flight.
    await render("b.html");
    await settle();
    await render("a.html");
    await settle();
    // The frame that loads now may show a.html from before the save: it can't be edited.
    show("a.html", "doc-a-before-save", PAGE_A);
    expect(useRenderedPreviewSourceStore.getState().sources["doc-a-before-save"]).toBeUndefined();
    releaseWrites();
    await settle();
    expect(writes).toHaveLength(1);
    // The save is done and the preview reloads into the saved page, which can be edited.
    show("a.html", "doc-a-saved", files.get("a.html") ?? "");
    expect(useRenderedPreviewSourceStore.getState().sources["doc-a-saved"]).toBe(files.get("a.html"));
    await color(SECOND_P, "blue");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(2);
    expect(files.get("a.html")).toContain("color: red");
    expect(files.get("a.html")).toContain("color: blue");
    expect(warnings).toEqual([]);
  });

  test("says so when the page took the save but Files kept a different version", async () => {
    await enter("a.html");
    await color(H1, "red");
    nextWriteWorkspaceOnly = true;
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(1);
    expect(errors).toHaveLength(0);
    expect(warnings).toEqual([
      "Your changes are saved on the page, but Files has a different version of it, so Files keeps that one.",
    ]);
  });

  test("does not let an old failed Retry overwrite a newer save to the same style", async () => {
    await enter("a.html");
    await color(H1, "red");
    failNextWrite = true;
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    const retry = errors[0]?.action;
    expect(retry?.label).toBe("Retry");
    // The failed save reloaded the preview to the page as saved.
    show("a.html", "doc-a-reloaded", files.get("a.html") ?? "");

    await enter("a.html");
    await color(H1, "green");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(files.get("a.html")).toContain("color: green");

    await act(async () => retry?.onClick());
    await settle();
    expect(writes).toHaveLength(1);
    expect(files.get("a.html")).toContain("color: green");
    expect(files.get("a.html")).not.toContain("color: red");
  });

  test("saves once when the chat is on screen in two panes, and only the owning pane follows its page", async () => {
    await render("a.html", true, "b.html");
    await enter("a.html");
    await color(H1, "red");
    await settle();
    // The other pane shows b.html but doesn't own the session: no re-bind.
    expect(useEditStore.getState().editedPath).toBe("a.html");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes.map((w) => w.path)).toEqual(["a.html"]);
  });

  test("ends the session, saved, when the pane that owns it goes away", async () => {
    await render("a.html", true, "a.html");
    await enter("a.html");
    await color(H1, "red");
    await act(async () => root.render(<Harness path="a.html" isHtml otherPanePath="a.html" ownerGone />));
    await settle();
    // The surviving pane can't save this session, so it must not stay open.
    expect(useEditStore.getState().editModeTaskId).toBeNull();
    expect(writes.map((w) => w.path)).toEqual(["a.html"]);
    expect(writes[0]?.html).toContain("color: red");
  });

  test("saves edits when the user exits while the save's read is still slow", async () => {
    holdReads();
    await enter("a.html");
    await color(H1, "red");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    releaseReads();
    await settle();
    expect(writes.map((w) => w.path)).toEqual(["a.html"]);
    expect(writes[0]?.html).toContain("color: red");
    expect(errors).toHaveLength(0);
  });

  test("saves edits when the user moves to another page while the save's read is still slow", async () => {
    holdReads();
    await enter("a.html");
    await color(H1, "red");
    await render("b.html");
    await settle();
    expect(useEditStore.getState().editedPath).toBe("b.html");
    await color(H1, "green");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    releaseReads();
    await settle();
    expect(writes.map((w) => w.path)).toEqual(["a.html", "b.html"]);
    expect(files.get("a.html")).toContain("color: red");
    expect(files.get("a.html")).not.toContain("color: green");
    expect(files.get("b.html")).toContain("color: green");
    expect(errors).toHaveLength(0);
  });

  test("rejects an edit whose element someone replaced before the slow save read the page", async () => {
    holdReads();
    await enter("a.html");
    await color(H1, "red");
    await act(async () => useEditStore.getState().setEditMode(false));
    // Another writer replaces the heading the user styled before the save reads the page.
    files.set("a.html", PAGE_A.replace("<h1>Page A</h1>", "<h1>Agent heading</h1>"));
    releaseReads();
    await settle();
    expect(files.get("a.html")).toContain("<h1>Agent heading</h1>");
    expect(files.get("a.html")).not.toContain("color: red");
    expect(warnings).toEqual(["This page changed while you were editing, so 1 of your changes wasn't saved."]);
  });

  test("makes the page editable again only with the reloaded document after a session ends", async () => {
    await enter("a.html");
    await color(H1, "red");
    await act(async () => useEditStore.getState().setEditMode(false));
    // The frame still shows the ended session's live edits: its document is forgotten.
    expect(useRenderedPreviewSourceStore.getState().sources["doc-a"]).toBeUndefined();
    await settle();
    // The save landed and the preview reloaded the page as saved.
    show("a.html", "doc-a-reloaded", files.get("a.html") ?? "");
    await enter("a.html");
    await color(SECOND_P, "blue");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(2);
    expect(files.get("a.html")).toContain("color: red");
    expect(files.get("a.html")).toContain("color: blue");
    expect(warnings).toHaveLength(0);
  });

  test("after a Desktop/Tablet switch mid-session, no frame that showed the session's edits stays editable", async () => {
    await enter("a.html");
    await color(H1, "red");
    // Switching the view size remounts the preview: a fresh document of the
    // same page, which the overlay attaches to and replays the edit into.
    show("a.html", "doc-a-tablet", PAGE_A);
    await act(async () => useEditStore.getState().setEditDocument("doc-a-tablet"));
    await color(SECOND_P, "blue");
    // Exit, then come straight back before the save has landed.
    holdReads();
    await act(async () => useEditStore.getState().setEditMode(false));
    const sources = useRenderedPreviewSourceStore.getState();
    // Both frames show live edits their sources lack: neither can be picked until it reloads.
    expect(sources.sources["doc-a"]).toBeUndefined();
    expect(sources.sources["doc-a-tablet"]).toBeUndefined();
    await enter("a.html");
    useRenderedPreviewSourceStore.getState().hold("doc-a-tablet", PAGE_A, "a.html");
    expect(useRenderedPreviewSourceStore.getState().sources["doc-a-tablet"]).toBeUndefined();
    releaseReads();
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    // The session saved once, against the document it started on.
    expect(writes).toHaveLength(1);
    expect(files.get("a.html")).toContain("color: red");
    expect(files.get("a.html")).toContain("color: blue");
  });

  test("saves against the document the user edited, not another pane's newer copy of the page", async () => {
    // The agent rewrote the heading; a fullscreen copy shows it, the edited pane still shows "Page A".
    const agentPage = PAGE_A.replace("<h1>Page A</h1>", "<h1>Agent heading</h1>");
    files.set("a.html", agentPage);
    useRenderedPreviewSourceStore.getState().hold("doc-a-fullscreen", agentPage, "a.html");
    await enter("a.html");
    await color(H1, "red");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(files.get("a.html")).toBe(agentPage);
    expect(warnings).toEqual(["This page changed while you were editing, so 1 of your changes wasn't saved."]);
  });

  test("never writes a later session's edits over an earlier save of the same page it hadn't seen", async () => {
    holdWrites();
    await enter("a.html");
    await color(H1, "red");
    // A deck: on to the next slide and straight back while the first save is still on its way.
    await render("b.html");
    await render("a.html");
    // The cached slide comes back as a new frame of the source from before that save: it is
    // never a session's base, so even an edit that reached it can't be saved over the first save.
    show("a.html", "doc-a-back", PAGE_A);
    expect(useRenderedPreviewSourceStore.getState().sources["doc-a-back"]).toBeUndefined();
    await color(SECOND_P, "blue");
    await act(async () => useEditStore.getState().setEditMode(false));
    releaseWrites();
    await settle();
    expect(writes.map((w) => w.path)).toEqual(["a.html"]);
    expect(files.get("a.html")).toContain("color: red");
    expect(files.get("a.html")).not.toContain("color: blue");
    expect(errors.map((e) => e.message)).toEqual([
      "Couldn't load this page, so your changes weren't saved. Open Edit and make them again.",
    ]);
  });

  test("says the edits weren't saved, and never saves blind, when no page was shown", async () => {
    useRenderedPreviewSourceStore.getState().forget("doc-a");
    await enter("a.html");
    await color(H1, "red");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    expect(errors).toEqual([
      {
        message: "Couldn't load this page, so your changes weren't saved. Open Edit and make them again.",
        action: undefined,
      },
    ]);
  });

  test("reloads the preview when the edits can't be saved because their page was never known", async () => {
    await enter("a.html");
    // Desktop switched to Tablet: the old frame is gone, and the only edit lands
    // before the new frame reports itself.
    act(() => useRenderedPreviewSourceStore.getState().release("doc-a"));
    await color(H1, "red");
    show("a.html", "doc-a-tablet", PAGE_A);
    await act(async () => useEditStore.getState().setEditDocument("doc-a-tablet"));
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
    // The new frame shows the unsaved edit and was forgotten: it reloads, editable again.
    expect(useRenderedPreviewSourceStore.getState().sources["doc-a-tablet"]).toBeUndefined();
    expect(refreshRequests).toBe(1);
  });

  test("writes nothing when the session made no change", async () => {
    await enter("a.html");
    await act(async () => useEditStore.getState().setEditMode(false));
    await settle();
    expect(writes).toHaveLength(0);
  });
});
