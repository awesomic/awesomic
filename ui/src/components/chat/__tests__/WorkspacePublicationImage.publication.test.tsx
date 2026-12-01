import { describe, expect, jest, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const { WorkspacePublicationImage } = await import("../WorkspacePublicationImage");
const { WorkspaceImagePublicationReadyProvider } = await import("../workspace-image-publication-ready");

import type { WorkspaceImagePublicationTurn } from "../workspace-image-publication-ready";

const { IMAGE_PUBLICATION_BUDGET_MS } = await import("../../../lib/workspace-image-publication-controller");

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const SRC = "http://localhost/api/agent/sessions/session-1/files/images/x.png";

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

async function settle(): Promise<void> {
  for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
}

describe("workspace publication image", () => {
  test("one ready hint is one probe: a phase change does not probe again", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) {
        probes += 1;
        // The file is there: the probe succeeds.
        return new Response("x", { status: 206 });
      }
      return new Response("x", { status: 200 });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <WorkspaceImagePublicationReadyProvider signal={{ nonce: 1, sessionId: SESSION_ID, paths: ["images/x.png"] }}>
            <WorkspacePublicationImage sessionId={SESSION_ID} path="images/x.png" src={SRC} alt="x" />
          </WorkspaceImagePublicationReadyProvider>,
        ),
      );
      await act(async () => {
        await settle();
      });

      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");

      // The bytes never arrive. Each failure is one more chance for the ready
      // hint to wake the publication: it must not.
      for (let round = 0; round < 3; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
      }

      expect(probes).toBe(1);
      expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
        "exhausted",
      );
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("the publication starts with the mount, so the deadline covers the native request", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) {
        probes += 1;
        return new Response("x", { status: 206 });
      }
      return new Response("x", { status: 200 });
    };
    const { root, container } = setupDom();
    try {
      await act(async () =>
        root.render(<WorkspacePublicationImage sessionId={SESSION_ID} path="images/x.png" src={SRC} alt="x" />),
      );
      await act(async () => {
        await settle();
      });

      // The probe runs before any image failure: the publication's deadline
      // covers the native request too, not only the probe ladder.
      expect(probes).toBe(1);
      expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
        "loading",
      );
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a lazy image's publication starts with its request, not with the mount", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) {
        probes += 1;
        return new Response("x", { status: 206 });
      }
      return new Response("x", { status: 200 });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <WorkspacePublicationImage sessionId={SESSION_ID} path="images/x.png" src={SRC} alt="x" loading="lazy" />,
        ),
      );
      await act(async () => {
        await settle();
      });

      // The browser has not asked for a lazy image yet, so nothing is
      // published: a deadline from the mount would expire while the person
      // had not even scrolled to the image.
      expect(probes).toBe(0);

      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await settle();
      });

      // The request failed: the publication starts now.
      expect(probes).toBe(1);
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a retry asks for the bytes again, with a different URL", async () => {
    const originalFetch = globalThis.fetch;
    const sources: string[] = [];
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Response("nope", { status: 401 });
    };
    const { root, container, window } = setupDom();
    const render = async (retryToken: number) => {
      await act(async () =>
        root.render(
          <WorkspacePublicationImage
            sessionId={SESSION_ID}
            path="images/x.png"
            src={SRC}
            alt="x"
            retryToken={retryToken}
            onPublicationSourceChange={(source) => sources.push(source)}
          />,
        ),
      );
      await act(async () => {
        await settle();
      });
    };
    try {
      await render(0);
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      const firstSrc = image.getAttribute("src");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await settle();
      });

      await render(1);

      // The retry must not reuse the URL the browser already failed on.
      const retried = container.querySelector("img");
      expect(retried?.getAttribute("src")).not.toBe(firstSrc);
      // And the surface is told about the URL the image actually renders, so a
      // lightbox does not open the cached failure the retry bypassed.
      expect(sources.at(-1)).toBe(retried?.getAttribute("src"));
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("a byte read that answers for an older file is ignored", async () => {
    const originalFetch = globalThis.fetch;
    let releaseRead: ((value: Response) => void) | undefined;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Promise<Response>((resolve) => {
        releaseRead = resolve;
      });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(<WorkspacePublicationImage sessionId={SESSION_ID} path="images/x.png" src={SRC} alt="x" />),
      );
      await act(async () => {
        await settle();
      });
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      // The native request gets one more turn; the authenticated path takes
      // the attempt after that.
      for (let round = 0; round < 2; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
      }

      // The file changes while the byte read is in flight.
      await act(async () =>
        root.render(<WorkspacePublicationImage sessionId={SESSION_ID} path="images/y.png" src={SRC} alt="y" />),
      );
      await act(async () => {
        releaseRead?.(new Response("bytes", { status: 200, headers: { "Content-Type": "image/png" } }));
        await settle();
      });

      // The late answer belongs to the previous file: it must not be shown.
      expect(container.querySelector("img")?.getAttribute("src")).not.toContain("blob:");
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });

  test("the byte read is aborted when the image goes away", async () => {
    const originalFetch = globalThis.fetch;
    let readSignal: AbortSignal | undefined;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      readSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => {});
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(<WorkspacePublicationImage sessionId={SESSION_ID} path="images/x.png" src={SRC} alt="x" />),
      );
      await act(async () => {
        await settle();
      });
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      // The native request gets one more turn; the authenticated path takes
      // the attempt after that.
      for (let round = 0; round < 2; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
      }

      expect(readSignal).toBeDefined();
      expect(readSignal?.aborted).toBe(false);

      act(() => root.unmount());

      // The read must not keep running after the image is gone.
      expect(readSignal?.aborted).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  for (const { contentType, becomesBlob } of [
    { contentType: "image/svg+xml", becomesBlob: false },
    { contentType: "text/html", becomesBlob: false },
    { contentType: "image/png", becomesBlob: true },
  ]) {
    test(`authenticated ${contentType} bytes ${becomesBlob ? "become" : "never become"} a same-origin blob`, async () => {
      const originalFetch = globalThis.fetch;
      const originalCreate = URL.createObjectURL;
      let created = 0;
      URL.createObjectURL = (blob: Blob) => {
        created += 1;
        return originalCreate(blob);
      };
      const sources: string[] = [];
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) return new Response("x", { status: 206 });
        return new Response("<svg onload='alert(1)'/>", { status: 200, headers: { "Content-Type": contentType } });
      };
      const { root, container, window } = setupDom();
      try {
        await act(async () =>
          root.render(
            <WorkspacePublicationImage
              sessionId={SESSION_ID}
              path="images/x.png"
              src={SRC}
              alt="x"
              onPublicationSourceChange={(source) => sources.push(source)}
            />,
          ),
        );
        await act(async () => {
          await settle();
        });
        const image = container.querySelector("img");
        if (!image) throw new Error("missing image");
        for (let round = 0; round < 2; round += 1) {
          await act(async () => {
            image.dispatchEvent(new window.Event("error", { bubbles: true }));
            await settle();
          });
        }

        expect(created).toBe(becomesBlob ? 1 : 0);
        expect(sources.some((source) => source.startsWith("blob:"))).toBe(becomesBlob);
        if (!becomesBlob) {
          // A document-capable type stays on the file route: the image says it could not load.
          expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
            "exhausted",
          );
          expect(container.querySelector("img")?.getAttribute("src") ?? "").not.toContain("blob:");
        }
      } finally {
        act(() => root.unmount());
        URL.createObjectURL = originalCreate;
        globalThis.fetch = originalFetch;
      }
    });
  }

  test("authenticated bytes are released when an unretained image unmounts", async () => {
    const originalFetch = globalThis.fetch;
    const originalRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url);
      originalRevoke(url);
    };
    const sources: string[] = [];
    const reported: number[] = [];
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Response("bytes", { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <WorkspacePublicationImage
            sessionId={SESSION_ID}
            path="images/x.png"
            src={SRC}
            alt="x"
            onPublicationSourceChange={(source, number) => {
              sources.push(source);
              reported.push(number);
            }}
          />,
        ),
      );
      await act(async () => {
        await settle();
      });
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      for (let round = 0; round < 2; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
      }
      const blob = sources.at(-1) ?? "";
      expect(blob.startsWith("blob:")).toBe(true);
      // The bytes that came through the authenticated path are their own
      // attempt: they outrank the native request they replace.
      expect(reported.at(-1)).toBeGreaterThan(reported[0] ?? 0);

      act(() => root.unmount());

      expect(revoked.filter((url) => url === blob)).toHaveLength(1);
    } finally {
      URL.revokeObjectURL = originalRevoke;
      globalThis.fetch = originalFetch;
    }
  });

  test("the source report belongs to the publication that made it", async () => {
    const originalFetch = globalThis.fetch;
    const sources: string[] = [];
    const reported: number[] = [];
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Response("bytes", { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <WorkspacePublicationImage
            sessionId={SESSION_ID}
            path="images/x.png"
            src={SRC}
            alt="x"
            onPublicationSourceChange={(source, number) => {
              sources.push(source);
              reported.push(number);
            }}
          />,
        ),
      );
      await act(async () => {
        await settle();
      });
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      for (let round = 0; round < 2; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
      }
      expect(sources.at(-1)?.startsWith("blob:")).toBe(true);
      // The bytes that came through the authenticated path are their own
      // attempt: they outrank the native request they replace.
      expect(reported.at(-1)).toBeGreaterThan(reported[0] ?? 0);

      act(() => root.unmount());

      // The bytes stay the published source: the gallery may still open them.
      expect(sources.at(-1)?.startsWith("blob:")).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("releasing the bytes reports to the surface that owns the publication", async () => {
    const originalFetch = globalThis.fetch;
    const firstSources: string[] = [];
    const secondSources: string[] = [];
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: 206 });
      return new Response("bytes", { status: 200, headers: { "Content-Type": "image/png" } });
    };
    const { root, container, window } = setupDom();
    try {
      await act(async () =>
        root.render(
          <WorkspacePublicationImage
            sessionId={SESSION_ID}
            path="images/x.png"
            src={SRC}
            alt="x"
            onPublicationSourceChange={(source) => firstSources.push(source)}
          />,
        ),
      );
      await act(async () => {
        await settle();
      });
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      for (let round = 0; round < 2; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
      }
      expect(firstSources.at(-1)?.startsWith("blob:")).toBe(true);

      // The surface changes: the retiring publication's bytes must be released
      // to the surface that owned them, not to the next one.
      await act(async () =>
        root.render(
          <WorkspacePublicationImage
            sessionId={SESSION_ID}
            path="images/y.png"
            src={SRC}
            alt="y"
            onPublicationSourceChange={(source) => secondSources.push(source)}
          />,
        ),
      );
      await act(async () => {
        await settle();
      });

      // The first surface owns the retiring publication: the bytes it fetched
      // are reported to it, and the next surface never heard about them.
      expect(firstSources.at(-1)?.startsWith("blob:")).toBe(true);
      expect(secondSources.every((source) => !source.startsWith("blob:"))).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("the image bytes are requested at most three times", async () => {
    const originalFetch = globalThis.fetch;
    let probes = 0;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) {
        probes += 1;
        return new Response("x", { status: 206 });
      }
      return new Response("x", { status: 200 });
    };
    const { root, container, window } = setupDom();
    const render = async (nonce: number) => {
      await act(async () =>
        root.render(
          <WorkspaceImagePublicationReadyProvider signal={{ nonce, sessionId: SESSION_ID, paths: ["images/x.png"] }}>
            <WorkspacePublicationImage sessionId={SESSION_ID} path="images/x.png" src={SRC} alt="x" />
          </WorkspaceImagePublicationReadyProvider>,
        ),
      );
      await act(async () => {
        await settle();
      });
    };
    try {
      await render(1);
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");

      // Each new file-ready event is a new event: it may revive the
      // publication once. The image request itself is capped all the same.
      let highestAttempt = 0;
      for (let nonce = 1; nonce <= 5; nonce += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
        await render(nonce + 1);
        const attempt = Number(
          new URL(image.getAttribute("src") ?? SRC).searchParams.get("image_publication_retry") ?? 0,
        );
        highestAttempt = Math.max(highestAttempt, attempt);
      }

      expect(highestAttempt).toBeLessThanOrEqual(2);
      expect(probes).toBeGreaterThan(0);
      expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
        "exhausted",
      );
    } finally {
      act(() => root.unmount());
      globalThis.fetch = originalFetch;
    }
  });
  test("an image that gave up loads once its file-ready event arrives, however late", async () => {
    const originalFetch = globalThis.fetch;
    let inFiles = false;
    globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (headers.get("range")) return new Response("x", { status: inFiles ? 206 : 404 });
      return new Response("x", { status: 200 });
    };
    jest.useFakeTimers();
    const { root, container, window } = setupDom();
    const phases: string[] = [];
    const render = async (nonce: number | null) => {
      await act(async () =>
        root.render(
          <WorkspaceImagePublicationReadyProvider
            signal={nonce === null ? null : { nonce, sessionId: SESSION_ID, paths: ["images/x.png"] }}
          >
            <WorkspacePublicationImage
              sessionId={SESSION_ID}
              path="images/x.png"
              src={SRC}
              alt="x"
              onPublicationStateChange={(phase) => phases.push(phase)}
            />
          </WorkspaceImagePublicationReadyProvider>,
        ),
      );
      await act(async () => {
        await settle();
      });
    };
    const publicationState = () =>
      container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
    try {
      await render(null);
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await settle();
      });
      for (let elapsed = 0; elapsed <= IMAGE_PUBLICATION_BUDGET_MS; elapsed += 1000) {
        await act(async () => {
          jest.advanceTimersByTime(1000);
          await settle();
        });
      }
      expect(publicationState()).toBe("exhausted");

      // The turn end mirrored the file minutes after the image gave up.
      jest.advanceTimersByTime(5 * 60_000);
      inFiles = true;
      await render(1);
      expect(publicationState()).toBe("loading");
      expect(new URL(image.getAttribute("src") ?? SRC).searchParams.get("image_publication_retry")).toBe("1");

      await act(async () => {
        image.dispatchEvent(new window.Event("load", { bubbles: true }));
        await settle();
      });
      expect(publicationState()).toBe("loaded");
      // The surface hides its error tile as the revived publication runs, then shows the image.
      expect([...new Set(phases.slice(phases.lastIndexOf("exhausted")))]).toEqual(["exhausted", "loading", "loaded"]);
    } finally {
      act(() => root.unmount());
      jest.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });

  describe("a file the running turn has not handed to the project yet", () => {
    async function renderWithTurn(
      root: Root,
      turn: WorkspaceImagePublicationTurn | null,
      phases: string[],
    ): Promise<void> {
      await act(async () =>
        root.render(
          <WorkspaceImagePublicationReadyProvider signal={null} turn={turn}>
            <WorkspacePublicationImage
              sessionId={SESSION_ID}
              path="images/x.png"
              src={SRC}
              alt="x"
              onPublicationStateChange={(phase) => phases.push(phase)}
            />
          </WorkspaceImagePublicationReadyProvider>,
        ),
      );
      await act(async () => {
        await settle();
      });
    }

    async function runOutTheBudget(container: HTMLElement, window: Window): Promise<HTMLImageElement> {
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      await act(async () => {
        image.dispatchEvent(new window.Event("error", { bubbles: true }));
        await settle();
      });
      for (let elapsed = 0; elapsed <= IMAGE_PUBLICATION_BUDGET_MS; elapsed += 1000) {
        await act(async () => {
          jest.advanceTimersByTime(1000);
          await settle();
        });
      }
      return image;
    }

    test("keeps loading while the turn runs, then loads once the turn ends", async () => {
      const originalFetch = globalThis.fetch;
      let inFiles = false;
      let probes = 0;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          probes += 1;
          return new Response("x", { status: inFiles ? 206 : 404 });
        }
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        const image = await runOutTheBudget(container, window);
        // The ladder ran out while the turn was running: no error is shown or reported.
        expect(publicationState()).toBe("loading");
        expect(phases).not.toContain("exhausted");
        const probesWhileRunning = probes;

        // The turn ends; its sync has handed the file to the project.
        inFiles = true;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: null }, phases);
        expect(probes).toBe(probesWhileRunning + 1);
        expect(new URL(image.getAttribute("src") ?? SRC).searchParams.get("image_publication_retry")).toBe("1");

        await act(async () => {
          image.dispatchEvent(new window.Event("load", { bubbles: true }));
          await settle();
        });
        expect(publicationState()).toBe("loaded");
        expect(phases).not.toContain("exhausted");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("a file-ready hint loads a waiting image before the turn ends", async () => {
      const originalFetch = globalThis.fetch;
      let inFiles = false;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) return new Response("x", { status: inFiles ? 206 : 404 });
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const render = async (nonce: number | null) => {
        await act(async () =>
          root.render(
            <WorkspaceImagePublicationReadyProvider
              signal={nonce === null ? null : { nonce, sessionId: SESSION_ID, paths: ["images/x.png"] }}
              turn={{ sessionId: SESSION_ID, busy: true, endSeq: null }}
            >
              <WorkspacePublicationImage
                sessionId={SESSION_ID}
                path="images/x.png"
                src={SRC}
                alt="x"
                onPublicationStateChange={(phase) => phases.push(phase)}
              />
            </WorkspaceImagePublicationReadyProvider>,
          ),
        );
        await act(async () => {
          await settle();
        });
      };
      try {
        await render(null);
        const image = await runOutTheBudget(container, window);
        expect(phases).not.toContain("exhausted");

        inFiles = true;
        await render(1);
        await act(async () => {
          image.dispatchEvent(new window.Event("load", { bubbles: true }));
          await settle();
        });
        expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
          "loaded",
        );
        expect(phases).not.toContain("exhausted");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("an image whose bytes arrive while it waits stays loaded when the turn ends", async () => {
      const originalFetch = globalThis.fetch;
      let probes = 0;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          probes += 1;
          return new Response("x", { status: 404 });
        }
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        const image = await runOutTheBudget(container, window);
        await act(async () => {
          image.dispatchEvent(new window.Event("load", { bubbles: true }));
          await settle();
        });
        expect(publicationState()).toBe("loaded");
        const probesWhenLoaded = probes;

        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: null }, phases);
        for (let elapsed = 0; elapsed <= IMAGE_PUBLICATION_BUDGET_MS; elapsed += 1000) {
          await act(async () => {
            jest.advanceTimersByTime(1000);
            await settle();
          });
        }
        expect(publicationState()).toBe("loaded");
        expect(probes).toBe(probesWhenLoaded);
        expect(phases).not.toContain("exhausted");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("a probe still in flight when the turn ends does not decide the image", async () => {
      const originalFetch = globalThis.fetch;
      let inFiles = false;
      let releaseStaleProbe: ((response: Response) => void) | null = null;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          // The first probe answers late, with what it saw before the sync.
          if (releaseStaleProbe === null && !inFiles) {
            return new Promise<Response>((resolve) => {
              releaseStaleProbe = resolve;
            });
          }
          return new Response("x", { status: inFiles ? 206 : 404 });
        }
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        const image = container.querySelector("img");
        if (!image) throw new Error("missing image");
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
        expect(releaseStaleProbe).not.toBeNull();

        // The turn ends and its sync has handed the file over; then the stale probe answers 404.
        inFiles = true;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: null }, phases);
        await act(async () => {
          releaseStaleProbe?.(new Response("x", { status: 404 }));
          await settle();
        });
        // The fresh publication found the file and asked for the bytes again.
        expect(new URL(image.getAttribute("src") ?? SRC).searchParams.get("image_publication_retry")).toBe("1");
        await act(async () => {
          image.dispatchEvent(new window.Event("load", { bubbles: true }));
          await settle();
        });
        expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
          "loaded",
        );
        expect(phases).not.toContain("exhausted");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("an authenticated byte read in flight at the turn's end keeps its result", async () => {
      const originalFetch = globalThis.fetch;
      const originalCreate = URL.createObjectURL;
      URL.createObjectURL = () => "blob:test/turn-end";
      let releaseBytes: ((response: Response) => void) | null = null;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) return new Response("x", { status: 206 });
        return new Promise<Response>((resolve) => {
          releaseBytes = resolve;
        });
      };
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        const image = container.querySelector("img");
        if (!image) throw new Error("missing image");
        // Two native failures hand the last attempt to the authenticated byte read.
        for (let round = 0; round < 2; round += 1) {
          await act(async () => {
            image.dispatchEvent(new window.Event("error", { bubbles: true }));
            await settle();
          });
        }
        expect(releaseBytes).not.toBeNull();

        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: null }, phases);
        await act(async () => {
          releaseBytes?.(new Response("png", { status: 200, headers: { "Content-Type": "image/png" } }));
          await settle();
        });
        expect(phases).not.toContain("exhausted");
        expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:test/turn-end");
      } finally {
        act(() => root.unmount());
        URL.createObjectURL = originalCreate;
        globalThis.fetch = originalFetch;
      }
    });

    /**
     * The probe finds the file; then the authenticated download is asked for
     * it after two native failures. `downloads` answers each download in turn.
     */
    function byteReadFetch(downloads: Array<"missing" | "png">, presence: { present: boolean }) {
      const counts = { probes: 0, byteReads: 0 };
      const fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          counts.probes += 1;
          return new Response("x", { status: presence.present ? 206 : 404 });
        }
        const answer = downloads[Math.min(counts.byteReads, downloads.length - 1)];
        counts.byteReads += 1;
        if (answer === "png") return new Response("png", { status: 200, headers: { "Content-Type": "image/png" } });
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
      };
      return { fetch, counts };
    }

    async function failNatively(container: HTMLElement, window: Window, times: number): Promise<void> {
      const image = container.querySelector("img");
      if (!image) throw new Error("missing image");
      for (let round = 0; round < times; round += 1) {
        await act(async () => {
          image.dispatchEvent(new window.Event("error", { bubbles: true }));
          await settle();
        });
      }
    }

    test("an authenticated byte read that finds no file waits for the turn, then loads at its end", async () => {
      const originalFetch = globalThis.fetch;
      const originalCreate = URL.createObjectURL;
      URL.createObjectURL = () => "blob:test/byte-read-recovered";
      const presence = { present: true };
      const { fetch, counts } = byteReadFetch(["missing", "png"], presence);
      globalThis.fetch = fetch;
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        // The probe found the file; now it is being replaced, and the download
        // and the probes that follow find nothing.
        presence.present = false;
        await failNatively(container, window, 2);
        expect(counts.byteReads).toBe(1);
        await runOutTheRecheck();
        // The turn is still running: the missing file is not reported yet.
        expect(publicationState()).toBe("loading");
        expect(phases).not.toContain("exhausted");

        // The replacement lands, and the turn ends without a file-ready hint.
        presence.present = true;
        const probesBeforeTurnEnd = counts.probes;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: null }, phases);
        expect(counts.probes).toBe(probesBeforeTurnEnd + 1);
        // The bytes start their ladder over: a native retry, then the authenticated path again.
        await failNatively(container, window, 1);
        expect(counts.byteReads).toBe(2);
        expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:test/byte-read-recovered");
        expect(phases).not.toContain("exhausted");
      } finally {
        act(() => root.unmount());
        URL.createObjectURL = originalCreate;
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("an authenticated byte read that finds no file after the turn's early end recovers at its settlement", async () => {
      const originalFetch = globalThis.fetch;
      const presence = { present: true };
      const { fetch, counts } = byteReadFetch(["missing"], presence);
      globalThis.fetch = fetch;
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        // A question paused the turn before its sync.
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 10 }, phases);
        presence.present = false;
        await failNatively(container, window, 2);
        expect(counts.byteReads).toBe(1);
        await runOutTheRecheck();
        expect(publicationState()).toBe("exhausted");

        // The settlement after the sync looks again and finds the file.
        presence.present = true;
        const probesBeforeSettlement = counts.probes;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 11 }, phases);
        expect(counts.probes).toBe(probesBeforeSettlement + 1);
        expect(publicationState()).toBe("loading");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("a download that finds no file just before the deadline still waits for the running turn", async () => {
      const originalFetch = globalThis.fetch;
      let present = true;
      let releaseBytes: ((response: Response) => void) | null = null;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          if (present) return new Response("x", { status: 206 });
          // A slow probe: one is still on its way when the old budget would run out.
          return new Promise<Response>((resolve) => {
            setTimeout(() => resolve(new Response("x", { status: 404 })), 1000);
          });
        }
        return new Promise<Response>((resolve) => {
          releaseBytes = resolve;
        });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        await failNatively(container, window, 2);
        expect(releaseBytes).not.toBeNull();
        // The download answers late in the publication's budget: the file is gone.
        await act(async () => {
          jest.advanceTimersByTime(IMAGE_PUBLICATION_BUDGET_MS - 500);
          await settle();
        });
        present = false;
        await act(async () => {
          releaseBytes?.(new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
          await settle();
        });
        await runOutTheRecheck();
        // The old budget's deadline does not turn the missing file into a timeout.
        expect(phases).not.toContain("exhausted");
        expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
          "loading",
        );
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    for (const busy of [false, true]) {
      test(`a probe and a download that keep disagreeing ${busy ? "wait for the running turn" : "end as a missing file, not as a timeout"}, and a turn's end looks again`, async () => {
        const originalFetch = globalThis.fetch;
        const { fetch, counts } = byteReadFetch(["missing"], { present: true });
        globalThis.fetch = fetch;
        jest.useFakeTimers();
        const { root, container, window } = setupDom();
        const failures: Array<string | undefined> = [];
        const render = async (turn: WorkspaceImagePublicationTurn) => {
          await act(async () =>
            root.render(
              <WorkspaceImagePublicationReadyProvider signal={null} turn={turn}>
                <WorkspacePublicationImage
                  sessionId={SESSION_ID}
                  path="images/x.png"
                  src={SRC}
                  alt="x"
                  onPublicationStateChange={(phase, failure) => {
                    if (phase === "exhausted") failures.push(failure);
                  }}
                />
              </WorkspaceImagePublicationReadyProvider>,
            ),
          );
          await act(async () => {
            await settle();
          });
        };
        try {
          await render({ sessionId: SESSION_ID, busy, endSeq: null });
          await failNatively(container, window, 2);
          // The probe still finds the file: a native retry, then the authenticated path once more.
          await failNatively(container, window, 1);
          expect(counts.byteReads).toBe(2);
          expect(failures).toEqual(busy ? [] : ["not_found"]);
          const probesAfterEnd = counts.probes;
          await runOutTheRecheck();
          // Nothing asks again on its own, and no timeout replaces the answer.
          expect(counts.probes).toBe(probesAfterEnd);
          expect(failures).toEqual(busy ? [] : ["not_found"]);

          await render({ sessionId: SESSION_ID, busy: false, endSeq: 10 });
          expect(counts.probes).toBe(probesAfterEnd + 1);
        } finally {
          act(() => root.unmount());
          jest.useRealTimers();
          globalThis.fetch = originalFetch;
        }
      });
    }

    test("a file that disappears while the turn runs is looked for again at the turn's end", async () => {
      const originalFetch = globalThis.fetch;
      let present = true;
      let probes = 0;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          probes += 1;
          return new Response("x", { status: present ? 206 : 404 });
        }
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root } = setupDom();
      const phases: string[] = [];
      const render = async (nonce: number | null, busy: boolean) => {
        await act(async () =>
          root.render(
            <WorkspaceImagePublicationReadyProvider
              signal={nonce === null ? null : { nonce, sessionId: SESSION_ID, paths: ["images/x.png"] }}
              turn={{ sessionId: SESSION_ID, busy, endSeq: null }}
            >
              <WorkspacePublicationImage
                sessionId={SESSION_ID}
                path="images/x.png"
                src={SRC}
                alt="x"
                onPublicationStateChange={(phase) => phases.push(phase)}
              />
            </WorkspaceImagePublicationReadyProvider>,
          ),
        );
        await act(async () => {
          await settle();
        });
      };
      try {
        // The first probe finds the file; then the agent replaces it and a hint starts probes that 404.
        await render(null, true);
        present = false;
        await render(1, true);
        for (let elapsed = 0; elapsed <= IMAGE_PUBLICATION_BUDGET_MS; elapsed += 1000) {
          await act(async () => {
            jest.advanceTimersByTime(1000);
            await settle();
          });
        }
        expect(phases).not.toContain("exhausted");
        const probesBeforeTurnEnd = probes;

        present = true;
        await render(1, false);
        expect(probes).toBe(probesBeforeTurnEnd + 1);
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("a file-ready hint during an authenticated byte read keeps the read's result", async () => {
      const originalFetch = globalThis.fetch;
      const originalCreate = URL.createObjectURL;
      URL.createObjectURL = () => "blob:test/ready-hint";
      let releaseBytes: ((response: Response) => void) | null = null;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) return new Response("x", { status: 206 });
        return new Promise<Response>((resolve) => {
          releaseBytes = resolve;
        });
      };
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const render = async (nonce: number | null) => {
        await act(async () =>
          root.render(
            <WorkspaceImagePublicationReadyProvider
              signal={nonce === null ? null : { nonce, sessionId: SESSION_ID, paths: ["images/x.png"] }}
            >
              <WorkspacePublicationImage
                sessionId={SESSION_ID}
                path="images/x.png"
                src={SRC}
                alt="x"
                onPublicationStateChange={(phase) => phases.push(phase)}
              />
            </WorkspaceImagePublicationReadyProvider>,
          ),
        );
        await act(async () => {
          await settle();
        });
      };
      try {
        await render(null);
        const image = container.querySelector("img");
        if (!image) throw new Error("missing image");
        for (let round = 0; round < 2; round += 1) {
          await act(async () => {
            image.dispatchEvent(new window.Event("error", { bubbles: true }));
            await settle();
          });
        }
        expect(releaseBytes).not.toBeNull();

        // The turn's sync announces the file while its bytes are still on the way.
        await render(1);
        await act(async () => {
          releaseBytes?.(new Response("png", { status: 200, headers: { "Content-Type": "image/png" } }));
          await settle();
        });
        expect(phases).not.toContain("exhausted");
        expect(container.querySelector("img")?.getAttribute("src")).toBe("blob:test/ready-hint");
      } finally {
        act(() => root.unmount());
        URL.createObjectURL = originalCreate;
        globalThis.fetch = originalFetch;
      }
    });

    test("says the file is missing when it is still missing after the turn ended", async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) return new Response("x", { status: 404 });
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const failures: Array<string | undefined> = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await act(async () =>
          root.render(
            <WorkspaceImagePublicationReadyProvider
              signal={null}
              turn={{ sessionId: SESSION_ID, busy: true, endSeq: null }}
            >
              <WorkspacePublicationImage
                sessionId={SESSION_ID}
                path="images/x.png"
                src={SRC}
                alt="x"
                onPublicationStateChange={(phase, failure) => {
                  phases.push(phase);
                  failures.push(failure);
                }}
              />
            </WorkspaceImagePublicationReadyProvider>,
          ),
        );
        await runOutTheBudget(container, window);
        expect(publicationState()).toBe("loading");

        await act(async () =>
          root.render(
            <WorkspaceImagePublicationReadyProvider
              signal={null}
              turn={{ sessionId: SESSION_ID, busy: false, endSeq: null }}
            >
              <WorkspacePublicationImage
                sessionId={SESSION_ID}
                path="images/x.png"
                src={SRC}
                alt="x"
                onPublicationStateChange={(phase, failure) => {
                  phases.push(phase);
                  failures.push(failure);
                }}
              />
            </WorkspaceImagePublicationReadyProvider>,
          ),
        );
        for (let elapsed = 0; elapsed <= IMAGE_PUBLICATION_BUDGET_MS; elapsed += 1000) {
          await act(async () => {
            jest.advanceTimersByTime(1000);
            await settle();
          });
        }
        expect(publicationState()).toBe("exhausted");
        expect(failures.at(-1)).toBe("not_found");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("another chat's running turn does not hold this image's error", async () => {
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) return new Response("x", { status: 404 });
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      try {
        await renderWithTurn(
          root,
          { sessionId: "22222222-2222-4222-8222-222222222222", busy: true, endSeq: null },
          phases,
        );
        await runOutTheBudget(container, window);
        expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
          "exhausted",
        );
        expect(phases).toContain("exhausted");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("a denied read ends at once even while the turn runs", async () => {
      const originalFetch = globalThis.fetch;
      let probes = 0;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          probes += 1;
          return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
        }
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        await runOutTheBudget(container, window);
        expect(container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state")).toBe(
          "exhausted",
        );
        const probesBeforeTurnEnd = probes;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: null }, phases);
        // The turn's end is not a reason to ask again for a file access was denied to.
        expect(probes).toBe(probesBeforeTurnEnd);
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    async function runOutTheRecheck(): Promise<void> {
      for (let elapsed = 0; elapsed <= IMAGE_PUBLICATION_BUDGET_MS; elapsed += 1000) {
        await act(async () => {
          jest.advanceTimersByTime(1000);
          await settle();
        });
      }
    }

    // A question commits `awaiting_user` as it is asked, and a Stop commits `interrupted`, before the
    // provider exits and the turn's files sync; the turn's settlement then writes its own event after the sync.
    for (const early of ["a question", "a Stop"]) {
      test(`${early} ending the turn before its sync does not end the image: the settlement looks again`, async () => {
        const originalFetch = globalThis.fetch;
        let inFiles = false;
        let probes = 0;
        globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          if (headers.get("range")) {
            probes += 1;
            return new Response("x", { status: inFiles ? 206 : 404 });
          }
          return new Response("x", { status: 200 });
        };
        jest.useFakeTimers();
        const { root, container, window } = setupDom();
        const phases: string[] = [];
        const publicationState = () =>
          container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
        try {
          await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
          await runOutTheBudget(container, window);
          expect(publicationState()).toBe("loading");

          // The early event: the turn is no longer busy, but its files are not synced yet.
          await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 10 }, phases);
          await runOutTheRecheck();
          // The re-check ran out before the sync: the image says so for now.
          expect(publicationState()).toBe("exhausted");
          const probesBeforeSync = probes;

          // The sync hands the file over; the settlement's own event follows it.
          inFiles = true;
          await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 12 }, phases);
          expect(publicationState()).toBe("loading");
          for (let elapsed = 0; elapsed <= 3000 && probes === probesBeforeSync; elapsed += 1000) {
            await act(async () => {
              jest.advanceTimersByTime(1000);
              await settle();
            });
          }
          expect(probes).toBeGreaterThan(probesBeforeSync);

          const image = container.querySelector("img");
          if (!image) throw new Error("missing image");
          await act(async () => {
            image.dispatchEvent(new window.Event("load", { bubbles: true }));
            await settle();
          });
          expect(publicationState()).toBe("loaded");
        } finally {
          act(() => root.unmount());
          jest.useRealTimers();
          globalThis.fetch = originalFetch;
        }
      });
    }

    function fetchWithFile(state: { inFiles: boolean; probes: number }) {
      return async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          state.probes += 1;
          return new Response("x", { status: state.inFiles ? 206 : 404 });
        }
        return new Response("x", { status: 200 });
      };
    }

    async function waitForProbe(state: { probes: number }, before: number): Promise<void> {
      for (let elapsed = 0; elapsed <= 3000 && state.probes === before; elapsed += 1000) {
        await act(async () => {
          jest.advanceTimersByTime(1000);
          await settle();
        });
      }
    }

    test("a missing file is looked for through the next turn's end, then left alone", async () => {
      const originalFetch = globalThis.fetch;
      const file = { inFiles: false, probes: 0 };
      globalThis.fetch = fetchWithFile(file);
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        await runOutTheBudget(container, window);
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 10 }, phases);
        await runOutTheRecheck();
        expect(publicationState()).toBe("exhausted");

        // The next turn may be the resumed turn of a quick answer: its end looks again.
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: 10 }, phases);
        const probesBeforeNextEnd = file.probes;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 20 }, phases);
        await waitForProbe(file, probesBeforeNextEnd);
        expect(file.probes).toBeGreaterThan(probesBeforeNextEnd);
        await runOutTheBudget(container, window);
        expect(publicationState()).toBe("exhausted");

        // Later turns, questions and Stops included, leave the missing file alone.
        const probesAfterLookingAgain = file.probes;
        for (const endSeq of [30, 31, 40, 41]) {
          if (endSeq % 10 === 0) {
            await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: endSeq - 9 }, phases);
          }
          await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq }, phases);
          await act(async () => {
            jest.advanceTimersByTime(5000);
            await settle();
          });
        }
        expect(file.probes).toBe(probesAfterLookingAgain);
        expect(publicationState()).toBe("exhausted");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("repeated turn-ending events re-check a missing file a bounded number of times", async () => {
      const originalFetch = globalThis.fetch;
      const file = { inFiles: false, probes: 0 };
      globalThis.fetch = fetchWithFile(file);
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        await runOutTheBudget(container, window);
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 10 }, phases);
        await runOutTheBudget(container, window);
        // A Stop pressed again and again on the stopped chat writes a new `interrupted` each time;
        // the component allows three restarts (the longest real sequence), then stops asking.
        const restarted: boolean[] = [];
        for (let endSeq = 11; endSeq <= 16; endSeq += 1) {
          const before = file.probes;
          await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq }, phases);
          await runOutTheBudget(container, window);
          restarted.push(file.probes > before);
        }
        expect(restarted.filter(Boolean)).toHaveLength(3);
        expect(restarted.slice(3).some(Boolean)).toBe(false);
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("a question, then a Stop, both before the sync: the settlement still looks again", async () => {
      const originalFetch = globalThis.fetch;
      const file = { inFiles: false, probes: 0 };
      globalThis.fetch = fetchWithFile(file);
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        await runOutTheBudget(container, window);
        // The question's early `awaiting_user`, then a Stop's early `interrupted`: each re-check runs out.
        for (const endSeq of [10, 11]) {
          await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq }, phases);
          await runOutTheBudget(container, window);
          expect(publicationState()).toBe("exhausted");
        }
        // The sync hands the file over; the settlement's own event follows it.
        file.inFiles = true;
        const probesBeforeSettlement = file.probes;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 12 }, phases);
        await waitForProbe(file, probesBeforeSettlement);
        expect(file.probes).toBeGreaterThan(probesBeforeSettlement);
        const image = container.querySelector("img");
        if (!image) throw new Error("missing image");
        await act(async () => {
          image.dispatchEvent(new window.Event("load", { bubbles: true }));
          await settle();
        });
        expect(publicationState()).toBe("loaded");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("a quick answer before the settlement: the resumed turn's end looks again", async () => {
      const originalFetch = globalThis.fetch;
      const file = { inFiles: false, probes: 0 };
      globalThis.fetch = fetchWithFile(file);
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        await runOutTheBudget(container, window);
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 10 }, phases);
        await runOutTheBudget(container, window);
        expect(publicationState()).toBe("exhausted");
        // The answer resumes the turn before its settlement, which then writes no event of its own.
        file.inFiles = true;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: 10 }, phases);
        expect(publicationState()).toBe("exhausted");
        const probesBeforeEnd = file.probes;
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 20 }, phases);
        await waitForProbe(file, probesBeforeEnd);
        expect(file.probes).toBeGreaterThan(probesBeforeEnd);
        const image = container.querySelector("img");
        if (!image) throw new Error("missing image");
        await act(async () => {
          image.dispatchEvent(new window.Event("load", { bubbles: true }));
          await settle();
        });
        expect(publicationState()).toBe("loaded");
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });

    test("an image that loads after ending as not found stays loaded when the turn settles", async () => {
      const originalFetch = globalThis.fetch;
      let probes = 0;
      globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        if (headers.get("range")) {
          probes += 1;
          return new Response("x", { status: 404 });
        }
        return new Response("x", { status: 200 });
      };
      jest.useFakeTimers();
      const { root, container, window } = setupDom();
      const phases: string[] = [];
      const publicationState = () =>
        container.querySelector("[data-publication-state]")?.getAttribute("data-publication-state");
      try {
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: true, endSeq: null }, phases);
        const image = await runOutTheBudget(container, window);
        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 10 }, phases);
        await runOutTheRecheck();
        expect(publicationState()).toBe("exhausted");

        // A late native load delivers the bytes before the settlement arrives.
        await act(async () => {
          image.dispatchEvent(new window.Event("load", { bubbles: true }));
          await settle();
        });
        expect(publicationState()).toBe("loaded");
        const probesWhenLoaded = probes;
        const sourceWhenLoaded = image.getAttribute("src");

        await renderWithTurn(root, { sessionId: SESSION_ID, busy: false, endSeq: 12 }, phases);
        await act(async () => {
          jest.advanceTimersByTime(5000);
          await settle();
        });
        expect(publicationState()).toBe("loaded");
        expect(probes).toBe(probesWhenLoaded);
        expect(image.getAttribute("src")).toBe(sourceWhenLoaded);
      } finally {
        act(() => root.unmount());
        jest.useRealTimers();
        globalThis.fetch = originalFetch;
      }
    });
  });
});
