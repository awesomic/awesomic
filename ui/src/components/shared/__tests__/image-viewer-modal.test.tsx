import { afterAll, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import * as __radixActual from "radix-ui";
import { act, createContext, type ReactNode, useContext, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectFile } from "@/api/files";

mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

const DialogCloseContext = createContext<(() => void) | null>(null);

// Radix only wires its real layout effects when a DOM exists at import time; this
// stand-in keeps the dialog contract (open state, Escape, overlay close) observable.
mock.module("radix-ui", () => ({
  ...__radixActual,
  Dialog: {
    Root: ({ children, onOpenChange }: { children: ReactNode; onOpenChange: (open: boolean) => void }) => {
      useEffect(() => {
        const closeOnEscape = (event: KeyboardEvent) => event.key === "Escape" && onOpenChange(false);
        document.addEventListener("keydown", closeOnEscape);
        return () => document.removeEventListener("keydown", closeOnEscape);
      }, [onOpenChange]);
      return <DialogCloseContext.Provider value={() => onOpenChange(false)}>{children}</DialogCloseContext.Provider>;
    },
    Portal: ({ children }: { children: ReactNode }) => <>{children}</>,
    Overlay: () => {
      const close = useContext(DialogCloseContext);
      return <button type="button" aria-label="Close overlay" onClick={() => close?.()} />;
    },
    Content: ({ children, onKeyDown }: { children: ReactNode; onKeyDown?: (event: unknown) => void }) => (
      <div role="dialog" onKeyDown={onKeyDown}>
        {children}
      </div>
    ),
    Description: ({ children }: { children: ReactNode }) => <p>{children}</p>,
    Title: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  },
}));

const { ImageViewerModal } = await import("../image-viewer-modal");
const { ImageGalleryProvider, ImageGalleryRow, useGalleryRows, useImageGallery } = await import("../image-gallery");
const { registerPublicationObjectUrl, releasePublicationObjectUrl } = await import("../publication-object-urls");
const { useProjectImageGallery } = await import("../../project/use-project-image-gallery");

afterAll(() => mock.restore());

function setup() {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    KeyboardEvent: window.KeyboardEvent,
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { container, root: createRoot(container), window: window as unknown as Window };
}

describe("ImageViewerModal", () => {
  test("renders the contained image and secondary file actions", async () => {
    const { container, root } = setup();
    await act(async () => {
      root.render(
        <ImageViewerModal
          items={[
            {
              id: "hero",
              url: "/files/hero.png",
              name: "hero.png",
              downloadUrl: "/files/hero.png/download",
              openInNewTabUrl: "/files/hero.png",
            },
          ]}
          onClose={() => {}}
        />,
      );
    });
    expect(container.querySelector("h2")?.textContent).toBe("hero.png");
    expect(container.querySelector("p")?.textContent).toBe("Full-size preview of hero.png.");
    expect(container.querySelector("img")?.className).toContain("object-contain");
    expect(container.querySelector('a[download="hero.png"]')?.getAttribute("href")).toBe("/files/hero.png/download");
    expect(container.querySelector('a[download="hero.png"]')?.textContent).toBe("Download");
    expect(container.querySelector('a[target="_blank"]')?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(container.querySelector('button[aria-label="Close"]')).not.toBeNull();
    act(() => root.unmount());
  });

  test("plays a video item with its own controls instead of an image", async () => {
    const { container, root } = setup();
    await act(async () => {
      root.render(
        <ImageViewerModal
          items={[
            { id: "gif", url: "/files/clip.gif", name: "clip.gif" },
            { id: "film", url: "/files/film.mp4", name: "film.mp4", kind: "video" },
          ]}
          index={1}
          onClose={() => {}}
        />,
      );
    });
    const video = container.querySelector("video");
    expect(video?.getAttribute("src")).toBe("/files/film.mp4");
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.getAttribute("aria-label")).toBe("film.mp4");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("film.mp4");
    act(() => root.unmount());
  });

  test("closes from its close button and returns focus to the thumbnail", async () => {
    const { container, root, window } = setup();
    const onClose = mock();
    const focus = mock();
    const returnFocusRef = { current: { focus } as unknown as HTMLElement };
    await act(async () =>
      root.render(
        <ImageViewerModal
          items={[{ id: "hero", url: "/hero.png", name: "hero.png" }]}
          onClose={onClose}
          returnFocusRef={returnFocusRef}
        />,
      ),
    );
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    if (!close) throw new Error("missing close button");
    await act(async () => close.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(focus).toHaveBeenCalledTimes(1);
  });

  test("shows a loading spinner instead of the image while the file is publishing", async () => {
    const { container, root } = setup();
    await act(async () => {
      root.render(
        <ImageViewerModal
          items={[
            {
              id: "hero",
              url: "/files/hero.png",
              name: "hero.png",
              status: "loading",
              downloadUrl: "/files/hero.png/download",
              openInNewTabUrl: "/files/hero.png",
            },
          ]}
          onClose={() => {}}
        />,
      );
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[role="status"]')?.getAttribute("aria-label")).toBe("Loading hero.png");
    expect(container.textContent).toContain("Loading image…");
    expect(container.querySelector('a[download="hero.png"]')).toBeNull();
    expect(container.querySelector('a[target="_blank"]')).toBeNull();
    act(() => root.unmount());
  });

  test("replaces the unreadable image with a message once publication fails", async () => {
    const { container, root } = setup();
    await act(async () => {
      root.render(
        <ImageViewerModal
          items={[
            {
              id: "hero",
              url: "/files/hero.png",
              name: "hero.png",
              status: "failed",
              downloadUrl: "/files/hero.png/download",
              openInNewTabUrl: "/files/hero.png",
            },
          ]}
          onClose={() => {}}
        />,
      );
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("couldn't be loaded");
    expect(container.querySelector('a[download="hero.png"]')).toBeNull();
    expect(container.querySelector('a[target="_blank"]')).toBeNull();
    act(() => root.unmount());
  });

  test("closes on Escape", async () => {
    const { root, window } = setup();
    const onClose = mock();
    await act(async () =>
      root.render(<ImageViewerModal items={[{ id: "hero", url: "/hero.png", name: "hero.png" }]} onClose={onClose} />),
    );
    const event = new window.Event("keydown", { bubbles: true });
    Object.defineProperty(event, "key", { value: "Escape" });
    await act(async () => document.dispatchEvent(event));
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  test("closes when the overlay asks the dialog to close", async () => {
    const { container, root, window } = setup();
    const onClose = mock();
    const focus = mock();
    const returnFocusRef = { current: { focus } as unknown as HTMLElement };
    await act(async () =>
      root.render(
        <ImageViewerModal
          items={[{ id: "hero", url: "/hero.png", name: "hero.png" }]}
          onClose={onClose}
          returnFocusRef={returnFocusRef}
        />,
      ),
    );
    const overlay = container.querySelector<HTMLButtonElement>('button[aria-label="Close overlay"]');
    if (!overlay) throw new Error("missing overlay");
    await act(async () => overlay.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(focus).toHaveBeenCalledTimes(1);
  });

  test("pages through a gallery with buttons and arrow keys, showing a counter", async () => {
    const { container, root, window } = setup();
    const items = ["a.png", "b.png", "c.png"].map((name) => ({ id: name, url: `/files/${name}`, name }));
    await act(async () => root.render(<ImageViewerModal items={items} onClose={() => {}} />));
    const counter = () => container.querySelector('[data-slot="image-viewer-counter"]')?.textContent;
    expect(counter()).toBe("1 / 3");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Previous image"]')?.disabled).toBe(true);
    const next = container.querySelector<HTMLButtonElement>('button[aria-label="Next image"]');
    if (!next) throw new Error("missing next button");
    await act(async () => next.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(counter()).toBe("2 / 3");
    expect(container.querySelector("h2")?.textContent).toBe("b.png");
    const dialog = container.querySelector('[data-slot="image-viewer"]') ?? container.querySelector('[role="dialog"]');
    const pressKey = async (key: string) => {
      const event = new window.Event("keydown", { bubbles: true });
      Object.defineProperty(event, "key", { value: key });
      await act(async () => dialog?.dispatchEvent(event));
    };
    await pressKey("ArrowRight");
    expect(counter()).toBe("3 / 3");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Next image"]')?.disabled).toBe(true);
    await pressKey("ArrowRight");
    expect(counter()).toBe("3 / 3");
    await pressKey("ArrowLeft");
    await pressKey("ArrowLeft");
    expect(container.querySelector("h2")?.textContent).toBe("a.png");
    act(() => root.unmount());
  });

  test("hides the counter and pager for a single image", async () => {
    const { container, root } = setup();
    await act(async () =>
      root.render(<ImageViewerModal items={[{ id: "hero", url: "/hero.png", name: "hero.png" }]} onClose={() => {}} />),
    );
    expect(container.querySelector('[data-slot="image-viewer-counter"]')).toBeNull();
    expect(container.querySelector('button[aria-label="Next image"]')).toBeNull();
    act(() => root.unmount());
  });
});

describe("ImageGalleryProvider", () => {
  function Card({ names }: { names: string[] }) {
    const ref = useRef<HTMLDivElement>(null);
    const gallery = useImageGallery(
      names.map((name) => ({ id: name, url: `/files/${name}`, name })),
      ref,
    );
    return (
      <div ref={ref}>
        {names.map((name) => (
          <button key={name} type="button" aria-label={`open ${name}`} onClick={() => gallery.open(name)} />
        ))}
        {gallery.viewer}
      </div>
    );
  }

  test("pages through every card's images in on-page order", async () => {
    const { container, root, window } = setup();
    await act(async () =>
      root.render(
        <ImageGalleryProvider>
          <Card names={["first.png"]} />
          <Card names={["second.png", "third.png"]} />
        </ImageGalleryProvider>,
      ),
    );
    const open = container.querySelector<HTMLButtonElement>('button[aria-label="open second.png"]');
    if (!open) throw new Error("missing trigger");
    await act(async () => open.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(container.querySelector("h2")?.textContent).toBe("second.png");
    expect(container.querySelector('[data-slot="image-viewer-counter"]')?.textContent).toBe("2 / 3");
    const previous = container.querySelector<HTMLButtonElement>('button[aria-label="Previous image"]');
    await act(async () => previous?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(container.querySelector("h2")?.textContent).toBe("first.png");
    expect(container.querySelectorAll('[role="dialog"]').length).toBe(1);
    act(() => root.unmount());
  });

  test("keeps the same image shown in two messages as two stops", async () => {
    const { container, root, window } = setup();
    await act(async () =>
      root.render(
        <ImageGalleryProvider>
          <Card names={["same.png"]} />
          <Card names={["same.png", "other.png"]} />
        </ImageGalleryProvider>,
      ),
    );
    const open = container.querySelector<HTMLButtonElement>('button[aria-label="open same.png"]');
    await act(async () => open?.dispatchEvent(new window.Event("click", { bubbles: true })));
    const counter = () => container.querySelector('[data-slot="image-viewer-counter"]')?.textContent;
    expect(counter()).toBe("1 / 3");
    const next = () => container.querySelector<HTMLButtonElement>('button[aria-label="Next image"]');
    await act(async () => next()?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(counter()).toBe("2 / 3");
    await act(async () => next()?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(counter()).toBe("3 / 3");
    expect(container.querySelector("h2")?.textContent).toBe("other.png");
    act(() => root.unmount());
  });

  test("falls back to a viewer over the card's own images without a provider", async () => {
    const { container, root, window } = setup();
    await act(async () => root.render(<Card names={["a.png", "b.png"]} />));
    const open = container.querySelector<HTMLButtonElement>('button[aria-label="open b.png"]');
    await act(async () => open?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(container.querySelector('[data-slot="image-viewer-counter"]')?.textContent).toBe("2 / 2");
    act(() => root.unmount());
  });
});

describe("ImageGalleryProvider lifecycle", () => {
  test("repeated renders never revoke a no-longer-listed row's bytes", async () => {
    const { container, root, window } = setup();
    const originalRevoke = URL.revokeObjectURL;
    const revoked: string[] = [];
    URL.revokeObjectURL = (url) => {
      revoked.push(url);
      originalRevoke(url);
    };
    const blob = URL.createObjectURL(new Blob(["image"]));
    registerPublicationObjectUrl(blob);
    let position = 0;
    const row = { rowId: "retained", position: () => position };
    function Card({ url, name }: { url: string; name: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const gallery = useImageGallery([{ id: name, url, name }], ref);
      return (
        <div ref={ref}>
          <button type="button" aria-label={`open ${name}`} onClick={() => gallery.open(name)} />
        </div>
      );
    }
    const render = () =>
      root.render(
        <ImageGalleryProvider>
          <ImageGalleryRow value={row}>
            <Card url={blob} name="retained" />
          </ImageGalleryRow>
          <Card url="/other.png" name="other" />
        </ImageGalleryProvider>,
      );
    try {
      await act(async () => render());
      releasePublicationObjectUrl(blob);
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="open other"]');
      if (!trigger) throw new Error("missing other image");
      await act(async () => trigger.dispatchEvent(new window.Event("click", { bubbles: true })));
      position = -1;
      await act(async () => render());
      expect(revoked).not.toContain(blob);
      await act(async () => render());
      expect(revoked).not.toContain(blob);
      position = 0;
      await act(async () => render());
      const previous = container.querySelector<HTMLButtonElement>('button[aria-label="Previous image"]');
      if (!previous || previous.disabled) throw new Error("retained image is missing");
      await act(async () => previous.click());
      expect(container.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe(blob);
    } finally {
      act(() => root.unmount());
      URL.revokeObjectURL = originalRevoke;
    }
    expect(revoked.filter((url) => url === blob)).toHaveLength(1);
  });
  test("closes the viewer when the open image's card leaves the page", async () => {
    const { container, root, window } = setup();
    function Card({ name }: { name: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const gallery = useImageGallery([{ id: name, url: `/files/${name}`, name }], ref);
      return (
        <div ref={ref}>
          <button type="button" aria-label={`open ${name}`} onClick={() => gallery.open(name)} />
        </div>
      );
    }
    const render = (names: string[]) =>
      root.render(
        <ImageGalleryProvider>
          {names.map((name) => (
            <Card key={name} name={name} />
          ))}
        </ImageGalleryProvider>,
      );
    await act(async () => render(["a.png", "b.png"]));
    const open = container.querySelector<HTMLButtonElement>('button[aria-label="open b.png"]');
    await act(async () => open?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(container.querySelector("h2")?.textContent).toBe("b.png");
    await act(async () => render(["a.png"]));
    expect(container.querySelector('[data-slot="image-viewer"]')).toBeNull();
    act(() => root.unmount());
  });

  test("pages through every loaded row of a windowed history in conversation order", async () => {
    const { container, root, window } = setup();
    function Card({ name, status }: { name: string; status: "loading" | "ready" }) {
      const ref = useRef<HTMLDivElement>(null);
      const gallery = useImageGallery([{ id: name, url: `/files/${name}`, name, status }], ref);
      return (
        <div ref={ref}>
          <button type="button" aria-label={`open ${name}`} onClick={() => gallery.open(name)} />
        </div>
      );
    }
    // Every row of the history holds one image named after it; only `mounted` rows are on the page.
    function History({ rows, mounted, status }: { rows: string[]; mounted: string[]; status: "loading" | "ready" }) {
      const galleryRow = useGalleryRows(rows);
      return (
        <>
          {mounted.map((name) => (
            <ImageGalleryRow key={name} value={galleryRow(name)}>
              <Card name={name} status={status} />
            </ImageGalleryRow>
          ))}
        </>
      );
    }
    const render = (rows: string[], mounted: string[], status: "loading" | "ready" = "ready") =>
      root.render(
        <ImageGalleryProvider>
          <History rows={rows} mounted={mounted} status={status} />
        </ImageGalleryProvider>,
      );
    const click = async (label: string) => {
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      await act(async () => button?.dispatchEvent(new window.Event("click", { bubbles: true })));
    };
    const counter = () => container.querySelector('[data-slot="image-viewer-counter"]')?.textContent;
    const title = () => container.querySelector("h2")?.textContent;
    const rows = ["a.png", "b.png", "c.png", "d.png"];

    // The reader saw the end first, then jumped to the start: windows met in reverse order.
    await act(async () => render(rows, ["c.png", "d.png"]));
    await act(async () => render(rows, ["a.png"]));
    await click("open a.png");
    expect(counter()).toBe("1 / 3");
    await click("Next image");
    expect(title()).toBe("c.png");

    // c scrolls back in, still loading: the same stop, not a second one.
    await act(async () => render(rows, ["b.png", "c.png"], "loading"));
    expect(title()).toBe("c.png");
    expect(counter()).toBe("3 / 4");

    // A scrolled-out message is deleted while nothing on the page changes: it leaves the gallery.
    await act(async () => render(["b.png", "c.png", "d.png"], ["b.png", "c.png"], "loading"));
    expect(title()).toBe("c.png");
    expect(counter()).toBe("2 / 3");
    act(() => root.unmount());
  });

  test("keeps two cards of the same image in one history row as two stops, across scrolling", async () => {
    const { container, root, window } = setup();
    function Card({ caption }: { caption: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const gallery = useImageGallery([{ id: "same.png", url: "/files/same.png", name: caption }], ref);
      return (
        <div ref={ref}>
          <button type="button" aria-label={`open ${caption}`} onClick={() => gallery.open("same.png")} />
        </div>
      );
    }
    function History({ mounted }: { mounted: boolean }) {
      const galleryRow = useGalleryRows(["x"]);
      return mounted ? (
        <ImageGalleryRow value={galleryRow("x")}>
          <Card caption="first" />
          <Card caption="second" />
        </ImageGalleryRow>
      ) : null;
    }
    const render = (mounted: boolean) =>
      root.render(
        <ImageGalleryProvider>
          <History mounted={mounted} />
        </ImageGalleryProvider>,
      );
    const counter = () => container.querySelector('[data-slot="image-viewer-counter"]')?.textContent;
    const title = () => container.querySelector("h2")?.textContent;

    await act(async () => render(true));
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="open second"]');
    await act(async () => button?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect([title(), counter()]).toEqual(["second", "2 / 2"]);
    await act(async () => render(false));
    expect([title(), counter()]).toEqual(["second", "2 / 2"]);
    await act(async () => render(true));
    expect([title(), counter()]).toEqual(["second", "2 / 2"]);
    act(() => root.unmount());
  });
  test("a row scrolled out, back in and out again before the viewer opens is listed once", async () => {
    const { container, root, window } = setup();
    function Card({ name }: { name: string }) {
      const ref = useRef<HTMLDivElement>(null);
      const gallery = useImageGallery([{ id: name, url: `/files/${name}`, name }], ref);
      return (
        <div ref={ref}>
          <button type="button" aria-label={`open ${name}`} onClick={() => gallery.open(name)} />
        </div>
      );
    }
    function History({ mounted }: { mounted: string[] }) {
      const galleryRow = useGalleryRows(["x.png", "y.png"]);
      return (
        <>
          {mounted.map((name) => (
            <ImageGalleryRow key={name} value={galleryRow(name)}>
              <Card name={name} />
            </ImageGalleryRow>
          ))}
        </>
      );
    }
    const render = (mounted: string[]) =>
      root.render(
        <ImageGalleryProvider>
          <History mounted={mounted} />
        </ImageGalleryProvider>,
      );
    for (const mounted of [["x.png"], [], ["x.png"], [], ["y.png"]]) await act(async () => render(mounted));
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="open y.png"]');
    await act(async () => button?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(container.querySelector('[data-slot="image-viewer-counter"]')?.textContent).toBe("2 / 2");
    act(() => root.unmount());
  });

  test("an earlier card of the row finishing loading does not move the open viewer", async () => {
    const { container, root, window } = setup();
    function Card({ names }: { names: string[] }) {
      const ref = useRef<HTMLDivElement>(null);
      const gallery = useImageGallery(
        names.map((name) => ({ id: name, url: `/files/${name}`, name })),
        ref,
      );
      return (
        <div ref={ref}>
          {names.map((name) => (
            <button key={name} type="button" aria-label={`open ${name}`} onClick={() => gallery.open(name)} />
          ))}
        </div>
      );
    }
    function History({ svgLoaded }: { svgLoaded: boolean }) {
      const galleryRow = useGalleryRows(["row"]);
      return (
        <ImageGalleryRow value={galleryRow("row")}>
          <Card names={svgLoaded ? ["logo.svg"] : []} />
          <Card names={["photo.png"]} />
        </ImageGalleryRow>
      );
    }
    const render = (svgLoaded: boolean) =>
      root.render(
        <ImageGalleryProvider>
          <History svgLoaded={svgLoaded} />
        </ImageGalleryProvider>,
      );
    await act(async () => render(false));
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="open photo.png"]');
    await act(async () => button?.dispatchEvent(new window.Event("click", { bubbles: true })));
    expect(container.querySelector("h2")?.textContent).toBe("photo.png");
    await act(async () => render(true));
    expect(container.querySelector("h2")?.textContent).toBe("photo.png");
    expect(container.querySelector('[data-slot="image-viewer-counter"]')?.textContent).toBe("2 / 2");
    act(() => root.unmount());
  });
});

describe("useProjectImageGallery", () => {
  const file = (id: string, name: string, mimeType: string) => ({ id, name, mimeType }) as unknown as ProjectFile;
  const files = [
    file("f1", "one.png", "image/png"),
    file("f2", "notes.md", "text/markdown"),
    file("f3", "logo.svg", "image/svg+xml"),
    file("f4", "two.jpg", "image/jpeg"),
  ];

  function List({
    onOpenDetails,
    onNavigationIntent,
  }: {
    onOpenDetails: (f: ProjectFile) => void;
    onNavigationIntent: () => void;
  }) {
    const gallery = useProjectImageGallery(files, onOpenDetails, onNavigationIntent);
    return (
      <div>
        {files.map((f) => (
          <button
            key={f.id}
            type="button"
            aria-label={`row ${f.name}`}
            data-file-row-id={f.id}
            onClick={() => gallery.openFile(f)}
          />
        ))}
        {gallery.viewer}
      </div>
    );
  }

  test("pages through the list's raster images and sends everything else to details", async () => {
    const { container, root, window } = setup();
    const previousCss = (globalThis as { CSS?: unknown }).CSS;
    Object.assign(globalThis, { CSS: { escape: (value: string) => value } });
    const onOpenDetails = mock();
    const onNavigationIntent = mock();
    await act(async () => root.render(<List onOpenDetails={onOpenDetails} onNavigationIntent={onNavigationIntent} />));
    const click = async (label: string) => {
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      await act(async () => button?.dispatchEvent(new window.Event("click", { bubbles: true })));
    };
    await click("row notes.md");
    await click("row logo.svg");
    expect(onOpenDetails.mock.calls.map(([f]) => (f as ProjectFile).name)).toEqual(["notes.md", "logo.svg"]);
    expect(container.querySelector('[data-slot="image-viewer"]')).toBeNull();

    await click("row two.jpg");
    expect(onNavigationIntent).toHaveBeenCalledTimes(1);
    expect(container.querySelector("h2")?.textContent).toBe("two.jpg");
    expect(container.querySelector('[data-slot="image-viewer-counter"]')?.textContent).toBe("2 / 2");

    const order: string[] = [];
    const row = container.querySelector<HTMLButtonElement>('button[aria-label="row two.jpg"]');
    if (!row) throw new Error("missing row");
    row.focus = () => order.push("row focused");
    onOpenDetails.mockImplementation(() => order.push("details opened"));
    await click("Details");
    expect(container.querySelector('[data-slot="image-viewer"]')).toBeNull();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    expect((onOpenDetails.mock.calls.at(-1)?.[0] as ProjectFile).name).toBe("two.jpg");
    // The row holds focus when the details dialog opens, so the dialog hands it back there.
    expect(order).toEqual(["row focused", "details opened"]);
    act(() => root.unmount());
    Object.assign(globalThis, { CSS: previousCss });
  });
});
