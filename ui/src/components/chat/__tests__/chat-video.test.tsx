import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";

const { ChatVideo } = await import("../chat-image");

const GLOBAL_KEYS = ["document", "window", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT", "setTimeout"] as const;

/** Installs a private DOM for one test and puts every global back afterwards, even on failure. */
async function withDom(run: (dom: { document: Document; window: Window }) => Promise<void>): Promise<void> {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = GLOBAL_KEYS.map((key) => [key, key in globals, globals[key]] as const);
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  try {
    // Retries run at once here; the real delays only space out requests. linkedom's
    // window falls through to globalThis, so this also patches the global timer.
    Object.assign(window, {
      setTimeout: (callback: () => void) => {
        callback();
        return 0;
      },
    });
    Object.assign(globals, { document, window, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    await run({ document: document as unknown as Document, window: window as unknown as Window });
  } finally {
    for (const [key, had, value] of saved) {
      if (had) globals[key] = value;
      else delete globals[key];
    }
  }
}

describe("ChatVideo", () => {
  test("re-requests a video that is still publishing, then falls back to a link to open the file", async () => {
    await withDom(async ({ document, window }) => {
      const container = document.getElementById("root");
      if (!container) throw new Error("missing root");
      const root = createRoot(container);
      try {
        act(() =>
          root.render(<ChatVideo src="/api/files/v/stream" openUrl="/api/files/v/download" label="clip.mp4" />),
        );
        const sources: (string | null)[] = [];
        for (let attempt = 0; attempt < 3; attempt++) {
          const video = container.querySelector("video");
          sources.push(video?.getAttribute("src") ?? null);
          await act(async () => video?.dispatchEvent(new window.Event("error")));
        }

        expect(sources).toEqual([
          "/api/files/v/stream",
          "/api/files/v/stream?video_retry=1",
          "/api/files/v/stream?video_retry=2",
        ]);
        expect(container.querySelector("video")).toBeNull();
        expect(container.querySelector("a")?.getAttribute("href")).toBe("/api/files/v/download");
        expect(container.textContent).toContain("Open clip.mp4");
      } finally {
        act(() => root.unmount());
      }
    });
  });
});
