import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { Activity, act, Profiler, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useComposerAttachmentDraftsStore } from "../../../stores/composer-attachment-drafts-store";
import type { PromptAttachmentDraft } from "../ImageAttachmentControl";
import { usePromptAttachmentUploads } from "../use-prompt-attachment-uploads";
import {
  type PromptAttachments,
  useComposerAttachmentKey,
  usePromptAttachments,
  useReleaseComposerAttachments,
} from "../use-prompt-attachments";

let mountedRoot: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (mountedRoot) await act(async () => mountedRoot?.unmount());
  mountedRoot = null;
});

describe("usePromptAttachments preview URL ownership", () => {
  test("revokes a rejected over-cap preview at once and keeps accepted ones past unmount", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const created: string[] = [];
    const revoked: string[] = [];
    URL.createObjectURL = () => {
      const url = `blob:prompt-${created.length + 1}`;
      created.push(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
    };
    let attachments: PromptAttachments | null = null;
    const Harness = () => {
      attachments = usePromptAttachments(1, () => {}, useComposerAttachmentKey(null));
      return null;
    };

    try {
      mountedRoot = createRoot(container);
      await act(async () => mountedRoot?.render(<Harness />));
      const firstUrl = URL.createObjectURL(new Blob(["first"]));
      const secondUrl = URL.createObjectURL(new Blob(["second"]));
      const drafts: PromptAttachmentDraft[] = [
        {
          id: "first",
          file: new File(["first"], "first.png", { type: "image/png" }),
          previewUrl: firstUrl,
        },
        {
          id: "second",
          file: new File(["second"], "second.png", { type: "image/png" }),
          previewUrl: secondUrl,
        },
      ];
      let accepted: PromptAttachmentDraft[] = [];
      await act(async () => {
        accepted = attachments?.appendPromptAttachments(drafts) ?? [];
      });

      expect(created).toEqual([firstUrl, secondUrl]);
      expect(accepted.map((draft) => draft.id)).toEqual(["first"]);
      expect(revoked).toEqual([secondUrl]);

      // Unmounting is also what hiding a kept-alive tab looks like to a
      // composer, so its previews stay; sending or removing frees them.
      await act(async () => mountedRoot?.unmount());
      mountedRoot = null;
      expect(revoked).toEqual([secondUrl]);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

describe("usePromptAttachments per-chat drafts", () => {
  test("a chat's attachments come back when its composer remounts, and stay apart from other chats", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    useComposerAttachmentDraftsStore.setState({ entries: {} });
    let attachments: PromptAttachments | null = null;
    const Harness = ({ chat }: { chat: string }) => {
      attachments = usePromptAttachments(5, () => {}, chat);
      return null;
    };
    const draft: PromptAttachmentDraft = {
      id: "kept",
      file: new File(["kept"], "kept.png", { type: "image/png" }),
      previewUrl: null,
    };

    mountedRoot = createRoot(container);
    await act(async () => mountedRoot?.render(<Harness chat="task:a" />));
    await act(async () => {
      attachments?.appendPromptAttachments([draft]);
    });
    await act(async () => mountedRoot?.render(<Harness chat="task:b" />));
    expect(attachments?.promptAttachments).toEqual([]);

    await act(async () => mountedRoot?.unmount());
    mountedRoot = createRoot(container);
    await act(async () => mountedRoot?.render(<Harness chat="task:a" />));
    expect(attachments?.promptAttachments).toEqual([draft]);

    // Sending clears the composer through the same setter; the entry goes with it.
    await act(async () => attachments?.setPromptAttachments([]));
    expect(useComposerAttachmentDraftsStore.getState().entries["task:a"]).toBeUndefined();
  });
});

describe("a chatless composer's attachments", () => {
  test("survive its tab being hidden, and are released when the composer is really gone", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    useComposerAttachmentDraftsStore.setState({ entries: {} });
    const originalRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
    };
    let attachments: PromptAttachments | null = null;
    let key = "";
    const Composer = () => {
      const hostRef = useRef<HTMLDivElement>(null);
      key = useComposerAttachmentKey(null);
      useReleaseComposerAttachments(key, hostRef);
      attachments = usePromptAttachments(5, () => {}, key);
      return <div ref={hostRef} />;
    };
    const Tab = ({ mode }: { mode: "visible" | "hidden" }) => (
      <Activity mode={mode}>
        <Composer />
      </Activity>
    );
    const draft: PromptAttachmentDraft = {
      id: "kept",
      file: new File(["kept"], "kept.png", { type: "image/png" }),
      previewUrl: "blob:kept",
    };

    try {
      mountedRoot = createRoot(container);
      await act(async () => mountedRoot?.render(<Tab mode="visible" />));
      await act(async () => {
        attachments?.appendPromptAttachments([draft]);
      });
      expect(useComposerAttachmentDraftsStore.getState().entries[key]?.drafts).toEqual([draft]);

      // Hiding runs the composer's effect cleanups, but it is still there.
      await act(async () => mountedRoot?.render(<Tab mode="hidden" />));
      await act(async () => mountedRoot?.render(<Tab mode="visible" />));
      expect(useComposerAttachmentDraftsStore.getState().entries[key]?.drafts).toEqual([draft]);
      expect(revoked).toEqual([]);

      await act(async () => mountedRoot?.unmount());
      mountedRoot = null;
      expect(useComposerAttachmentDraftsStore.getState().entries[key]).toBeUndefined();
      expect(revoked).toEqual(["blob:kept"]);
    } finally {
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

describe("usePromptAttachments list identity", () => {
  test("a composer re-render with no attachment change commits once and keeps the same list", async () => {
    // The composer re-renders on every keystroke. A fresh list each render made
    // the upload hook's effect schedule one more render per keystroke, which a
    // burst of queued keystrokes stacked into "Maximum update depth exceeded".
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    useComposerAttachmentDraftsStore.setState({ entries: {} });
    const lists: PromptAttachmentDraft[][] = [];
    let commits = 0;
    let type: ((text: string) => void) | null = null;
    const Composer = () => {
      const [text, setText] = useState("");
      type = setText;
      const { promptAttachments } = usePromptAttachments(4, () => {}, "task:list");
      usePromptAttachmentUploads("project-1", promptAttachments, "task:list");
      lists.push(promptAttachments);
      return <span>{text}</span>;
    };

    mountedRoot = createRoot(container);
    await act(async () =>
      mountedRoot?.render(
        <Profiler id="composer" onRender={() => commits++}>
          <Composer />
        </Profiler>,
      ),
    );
    commits = 0;
    await act(async () => type?.("h"));

    expect(commits).toBe(1);
    expect(new Set(lists).size).toBe(1);
  });
});
