import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { galleryVideoPlaybackCoordinator } from "../../../lib/gallery-video-playback";
import { galleryMediaUrl, useGalleryVideoPlayback } from "../use-gallery-video-playback";

type ObserverEntry = Pick<IntersectionObserverEntry, "isIntersecting" | "intersectionRatio">;

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly options: IntersectionObserverInit | undefined;
  private readonly callback: IntersectionObserverCallback;

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.callback = callback;
    this.options = options;
    FakeIntersectionObserver.instances.push(this);
  }

  observe() {}
  disconnect() {}
  unobserve() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  readonly root = null;
  readonly rootMargin = "0px";
  readonly thresholds = [];

  emit(entry: ObserverEntry): void {
    this.callback([entry as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

let root: Root;
let container: HTMLElement;
let playMock: ReturnType<typeof mock>;
let pauseMock: ReturnType<typeof mock>;
let loadMock: ReturnType<typeof mock>;
let reducedMotion = false;
let saveData = false;

function Harness({
  videoUrl = "/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/cover.mp4",
  explicitOnly = false,
  ownerId = "card-1",
}: {
  videoUrl?: string | null;
  explicitOnly?: boolean;
  ownerId?: string;
}) {
  const playback = useGalleryVideoPlayback(ownerId, videoUrl, { explicitOnly });
  return (
    <div ref={playback.containerRef}>
      <video
        ref={playback.videoRef}
        muted
        loop
        playsInline
        preload="none"
        onCanPlay={playback.onCanPlay}
        onPlaying={playback.onPlaying}
        onError={playback.onError}
      />
      {playback.showPlayPreview ? (
        <button type="button" onClick={playback.playExplicitly}>
          Play preview
        </button>
      ) : null}
      <output>{playback.videoPlaying ? "playing" : "poster"}</output>
    </div>
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(async () => {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  reducedMotion = false;
  saveData = false;
  FakeIntersectionObserver.instances = [];
  playMock = mock(() => Promise.resolve());
  pauseMock = mock(() => {});
  loadMock = mock(() => {});
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    navigator: {
      connection: {
        get saveData() {
          return saveData;
        },
        addEventListener() {},
        removeEventListener() {},
      },
    },
    HTMLElement: dom.window.HTMLElement,
    HTMLVideoElement: dom.window.HTMLVideoElement,
    Event: dom.window.Event,
    IntersectionObserver: FakeIntersectionObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(dom.window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: query.includes("reduced-motion") ? reducedMotion : false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
    }),
  });
  Object.defineProperties(dom.window.HTMLElement.prototype, {
    play: { configurable: true, value: playMock },
    pause: { configurable: true, value: pauseMock },
    load: { configurable: true, value: loadMock },
    currentTime: {
      configurable: true,
      get(this: { __t?: number }) {
        return this.__t ?? 0;
      },
      set(this: { __t?: number }, value: number) {
        this.__t = value;
      },
    },
  });
  container = dom.document.getElementById("root") as HTMLElement;
  root = createRoot(container);
  await act(async () => root.render(<Harness />));
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("useGalleryVideoPlayback", () => {
  test("attaches at the 320px boundary on both axes, starts only at half visibility, and detaches outside", async () => {
    const loadObserver = FakeIntersectionObserver.instances.find(
      (observer) => observer.options?.rootMargin === "320px 320px",
    );
    const playObserver = FakeIntersectionObserver.instances.find((observer) =>
      Array.isArray(observer.options?.threshold),
    );
    const video = container.querySelector("video") as HTMLVideoElement;

    expect(video.getAttribute("src")).toBeNull();
    await act(async () => loadObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
    await flush();
    expect(video.src).toContain("/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/cover.mp4");
    expect(playMock).not.toHaveBeenCalled();

    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("canplay", { bubbles: true }));
    });
    await act(async () => playObserver?.emit({ isIntersecting: true, intersectionRatio: 0.49 }));
    await flush();
    expect(playMock).not.toHaveBeenCalled();

    await act(async () => playObserver?.emit({ isIntersecting: true, intersectionRatio: 0.5 }));
    await flush();
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(video.muted).toBe(true);

    await act(async () => loadObserver?.emit({ isIntersecting: false, intersectionRatio: 0 }));
    await flush();
    expect(video.getAttribute("src")).toBeNull();
    expect(loadMock).toHaveBeenCalled();
    expect(pauseMock).toHaveBeenCalled();
  });

  test("reduced motion and Save-Data keep zero bytes until the accessible explicit action", async () => {
    await act(async () => root.unmount());
    reducedMotion = true;
    saveData = true;
    FakeIntersectionObserver.instances = [];
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
    const loadObserver = FakeIntersectionObserver.instances.find(
      (observer) => observer.options?.rootMargin === "320px 320px",
    );
    const video = container.querySelector("video") as HTMLVideoElement;

    await act(async () => loadObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
    await flush();
    expect(video.getAttribute("src")).toBeNull();
    expect(container.querySelector("button")?.textContent).toBe("Play preview");
    const playObserver = FakeIntersectionObserver.instances.find((observer) =>
      Array.isArray(observer.options?.threshold),
    );
    await act(async () => playObserver?.emit({ isIntersecting: true, intersectionRatio: 1 }));

    await act(async () => container.querySelector("button")?.dispatchEvent(new Event("click", { bubbles: true })));
    await flush();
    expect(video.getAttribute("src")).toContain("cover.mp4");
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("button")?.textContent).toBe("Play preview");

    pauseMock.mockClear();
    await act(async () => video.dispatchEvent(new Event("canplay", { bubbles: true })));
    expect(pauseMock).not.toHaveBeenCalled();
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("button")?.textContent).toBe("Play preview");
    await act(async () => video.dispatchEvent(new Event("playing", { bubbles: true })));
    expect(container.querySelector("button")).toBeNull();
  });

  test("auto-height embed mode is poster and explicit-play only", async () => {
    await act(async () => root.unmount());
    FakeIntersectionObserver.instances = [];
    root = createRoot(container);
    await act(async () => root.render(<Harness explicitOnly />));
    const loadObserver = FakeIntersectionObserver.instances.find(
      (observer) => observer.options?.rootMargin === "320px 320px",
    );
    const playObserver = FakeIntersectionObserver.instances.find((observer) =>
      Array.isArray(observer.options?.threshold),
    );
    const video = container.querySelector("video") as HTMLVideoElement;

    await act(async () => {
      loadObserver?.emit({ isIntersecting: true, intersectionRatio: 1 });
      playObserver?.emit({ isIntersecting: true, intersectionRatio: 1 });
    });
    await flush();

    expect(video.getAttribute("src")).toBeNull();
    expect(playMock).not.toHaveBeenCalled();
    expect(container.querySelector("button")).not.toBeNull();
  });

  test("denied explicit admission starts no media request", async () => {
    await act(async () => root.render(<Harness key="restricted" explicitOnly />));
    const settlements: (() => void)[] = [];
    const reserve = () => new Promise<void>((resolve) => settlements.push(resolve));
    galleryVideoPlaybackCoordinator.startNow("busy-first", reserve);
    galleryVideoPlaybackCoordinator.startNow("busy-second", reserve);
    try {
      const video = container.querySelector("video") as HTMLVideoElement;
      const requestedSources: string[] = [];
      loadMock.mockImplementation(function (this: HTMLVideoElement) {
        const source = this.getAttribute("src");
        if (source) requestedSources.push(source);
      });
      await act(async () => container.querySelector("button")?.click());
      expect(video.getAttribute("src")).toBeNull();
      expect(requestedSources).toEqual([]);
      expect(playMock).not.toHaveBeenCalled();
      expect(container.querySelector("button")?.textContent).toBe("Play preview");
    } finally {
      for (const settle of settlements) settle();
      galleryVideoPlaybackCoordinator.release("busy-first");
      galleryVideoPlaybackCoordinator.release("busy-second");
      await flush();
    }
  });

  test("explicit play rejection preserves the control for a direct retry", async () => {
    await act(async () => root.unmount());
    reducedMotion = true;
    FakeIntersectionObserver.instances = [];
    let attempts = 0;
    playMock.mockImplementation(() => {
      attempts += 1;
      return attempts === 1 ? Promise.reject(new Error("gesture rejected")) : Promise.resolve();
    });
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
    const button = () => container.querySelector("button") as HTMLButtonElement;

    await act(async () => button().dispatchEvent(new Event("click", { bubbles: true })));
    await flush();
    expect(button()).not.toBeNull();

    await act(async () => button().dispatchEvent(new Event("click", { bubbles: true })));
    expect(playMock).toHaveBeenCalledTimes(2);
  });

  test("explicit playback stays paused while hidden and retries after visibility returns", async () => {
    await act(async () => root.unmount());
    reducedMotion = true;
    FakeIntersectionObserver.instances = [];
    root = createRoot(container);
    await act(async () => root.render(<Harness />));
    const button = () => container.querySelector("button") as HTMLButtonElement;

    await act(async () => button().dispatchEvent(new Event("click", { bubbles: true })));
    expect(playMock).toHaveBeenCalledTimes(1);
    playMock.mockClear();
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => button().dispatchEvent(new Event("click", { bubbles: true })));
    expect(playMock).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await act(async () => button().dispatchEvent(new Event("click", { bubbles: true })));
    expect(playMock).toHaveBeenCalledTimes(1);
  });

  test("does not offer explicit playback when a restricted card has no video", async () => {
    await act(async () => root.unmount());
    reducedMotion = true;
    saveData = true;
    FakeIntersectionObserver.instances = [];
    root = createRoot(container);
    await act(async () => root.render(<Harness videoUrl={null} />));

    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("video")?.getAttribute("src")).toBeNull();
  });

  test("a refused autoplay (iOS Low Power Mode) keeps the poster, frees its slot and offers Play preview", async () => {
    playMock.mockImplementation(() => Promise.reject(Object.assign(new Error("denied"), { name: "NotAllowedError" })));
    const loadObserver = FakeIntersectionObserver.instances.find(
      (observer) => observer.options?.rootMargin === "320px 320px",
    );
    const playObserver = FakeIntersectionObserver.instances.find((observer) =>
      Array.isArray(observer.options?.threshold),
    );
    const video = container.querySelector("video") as HTMLVideoElement;

    await act(async () => loadObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
    await flush();
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("canplay", { bubbles: true }));
      playObserver?.emit({ isIntersecting: true, intersectionRatio: 1 });
    });
    await flush();
    await flush();

    expect(playMock).toHaveBeenCalledTimes(1);
    expect(container.querySelector("output")?.textContent).toBe("poster");
    expect(galleryVideoPlaybackCoordinator.snapshot().playing).toBe(0);

    // Scrolling does not hammer play() again; the visitor's tap does.
    await act(async () => playObserver?.emit({ isIntersecting: true, intersectionRatio: 0.9 }));
    await flush();
    expect(playMock).toHaveBeenCalledTimes(1);
    playMock.mockImplementation(() => Promise.resolve());
    const button = container.querySelector("button") as HTMLButtonElement;
    expect(button.textContent).toBe("Play preview");
    await act(async () => button.dispatchEvent(new Event("click", { bubbles: true })));
    expect(playMock).toHaveBeenCalledTimes(2);
    await act(async () => video.dispatchEvent(new Event("playing", { bubbles: true })));
    expect(container.querySelector("button")).toBeNull();
  });

  test("a play() interrupted by pause (AbortError) is not treated as a refusal", async () => {
    playMock.mockImplementation(() => Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    const loadObserver = FakeIntersectionObserver.instances.find(
      (observer) => observer.options?.rootMargin === "320px 320px",
    );
    const playObserver = FakeIntersectionObserver.instances.find((observer) =>
      Array.isArray(observer.options?.threshold),
    );
    const video = container.querySelector("video") as HTMLVideoElement;
    await act(async () => loadObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
    await flush();
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("canplay", { bubbles: true }));
      playObserver?.emit({ isIntersecting: true, intersectionRatio: 1 });
    });
    await flush();
    await flush();

    expect(container.querySelector("button")).toBeNull();
  });

  describe("autoplay refusal", () => {
    const observers = () => ({
      load: FakeIntersectionObserver.instances.find((observer) => observer.options?.rootMargin === "320px 320px"),
      play: FakeIntersectionObserver.instances.find((observer) => Array.isArray(observer.options?.threshold)),
    });
    const video = () => container.querySelector("video") as HTMLVideoElement;
    const rejectWith = (name: string) =>
      playMock.mockImplementation(() => Promise.reject(Object.assign(new Error(name), { name })));

    async function becomeVisibleAndPlayable(): Promise<void> {
      await act(async () => observers().load?.emit({ isIntersecting: true, intersectionRatio: 0 }));
      await flush();
      await act(async () => {
        video().dispatchEvent(new Event("loadedmetadata"));
        video().dispatchEvent(new Event("canplay", { bubbles: true }));
        observers().play?.emit({ isIntersecting: true, intersectionRatio: 1 });
      });
      await flush();
      await flush();
    }

    test("any other play() error is a playback failure, not a refusal", async () => {
      rejectWith("NotSupportedError");
      await becomeVisibleAndPlayable();
      expect(playMock).toHaveBeenCalledTimes(1);
      expect(container.querySelector("button")).toBeNull();
      expect(container.querySelector("output")?.textContent).toBe("poster");

      await act(async () => observers().play?.emit({ isIntersecting: true, intersectionRatio: 0.9 }));
      await flush();
      expect(playMock).toHaveBeenCalledTimes(1);
    });

    test("returning to the page lets a refused cover autoplay again", async () => {
      rejectWith("NotAllowedError");
      await becomeVisibleAndPlayable();
      expect(container.querySelector("button")?.textContent).toBe("Play preview");

      playMock.mockImplementation(() => Promise.resolve());
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      await act(async () => document.dispatchEvent(new Event("visibilitychange")));
      await flush();
      expect(playMock).toHaveBeenCalledTimes(2);
      await act(async () => video().dispatchEvent(new Event("playing", { bubbles: true })));
      expect(container.querySelector("output")?.textContent).toBe("playing");
    });

    test("a cover that starts playing clears the refusal, so it autoplays after scrolling back", async () => {
      rejectWith("NotAllowedError");
      await becomeVisibleAndPlayable();
      playMock.mockImplementation(() => Promise.resolve());
      await act(async () => video().dispatchEvent(new Event("playing", { bubbles: true })));
      await flush();
      const callsWhilePlaying = playMock.mock.calls.length;

      await act(async () => observers().play?.emit({ isIntersecting: true, intersectionRatio: 0 }));
      await flush();
      await act(async () => observers().play?.emit({ isIntersecting: true, intersectionRatio: 1 }));
      await flush();
      expect(playMock).toHaveBeenCalledTimes(callsWhilePlaying + 1);
      expect(container.querySelector("button")).toBeNull();
    });
  });

  test("plays every visible cover at once, with no playing cap", async () => {
    await act(async () => root.unmount());
    FakeIntersectionObserver.instances = [];
    root = createRoot(container);
    const owners = Array.from({ length: 6 }, (_, index) => `many-${index}`);
    await act(async () => root.render(owners.map((ownerId) => <Harness key={ownerId} ownerId={ownerId} />)));
    for (const observer of FakeIntersectionObserver.instances) {
      await act(async () => observer.emit({ isIntersecting: true, intersectionRatio: 1 }));
    }
    await flush();
    for (const video of Array.from(container.querySelectorAll("video"))) {
      await act(async () => {
        video.dispatchEvent(new Event("loadedmetadata"));
        video.dispatchEvent(new Event("canplay", { bubbles: true }));
      });
    }
    await flush();
    await flush();
    await flush();
    await flush();

    expect(playMock).toHaveBeenCalledTimes(6);
    expect(galleryVideoPlaybackCoordinator.snapshot().playing).toBe(6);
  });

  test("inside a horizontal carousel the card observes the carousel and the carousel observes the viewport", async () => {
    await act(async () => root.unmount());
    FakeIntersectionObserver.instances = [];
    const getComputedStyle = (element: Element) =>
      ({ overflowX: element.hasAttribute("data-carousel") ? "auto" : "visible" }) as CSSStyleDeclaration;
    Object.defineProperty(window, "getComputedStyle", { configurable: true, value: getComputedStyle });
    try {
      root = createRoot(container);
      await act(async () =>
        root.render(
          <div data-carousel>
            <Harness />
          </div>,
        ),
      );
      const carousel = container.querySelector("[data-carousel]");
      const loadObservers = FakeIntersectionObserver.instances.filter(
        (observer) => observer.options?.rootMargin === "320px 320px",
      );
      const cardObserver = loadObservers.find((observer) => observer.options?.root === carousel);
      const carouselObserver = loadObservers.find((observer) => observer.options?.root === null);
      const video = container.querySelector("video") as HTMLVideoElement;
      expect(cardObserver).toBeDefined();
      expect(carouselObserver).toBeDefined();

      await act(async () => cardObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
      await flush();
      expect(video.src).toBeFalsy();

      await act(async () => carouselObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
      await flush();
      expect(video.src).toContain("cover.mp4");
    } finally {
      Object.defineProperty(window, "getComputedStyle", { configurable: true, value: undefined });
    }
  });

  test("document hiding pauses a playing preview and keeps the poster on playback error", async () => {
    const loadObserver = FakeIntersectionObserver.instances.find(
      (observer) => observer.options?.rootMargin === "320px 320px",
    );
    const playObserver = FakeIntersectionObserver.instances.find((observer) =>
      Array.isArray(observer.options?.threshold),
    );
    const video = container.querySelector("video") as HTMLVideoElement;
    await act(async () => loadObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
    await flush();
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("canplay", { bubbles: true }));
    });
    await act(async () => playObserver?.emit({ isIntersecting: true, intersectionRatio: 1 }));
    await flush();
    await act(async () => video.dispatchEvent(new Event("playing", { bubbles: true })));
    await flush();
    expect(container.querySelector("output")?.textContent).toBe("playing");

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    await act(async () => document.dispatchEvent(new Event("visibilitychange")));
    await flush();
    expect(pauseMock).toHaveBeenCalled();
    expect(container.querySelector("output")?.textContent).toBe("poster");

    await act(async () => video.dispatchEvent(new Event("error")));
    await flush();
    expect(container.querySelector("output")?.textContent).toBe("poster");
  });

  test("clears a prior playback failure when a newer cover URL arrives", async () => {
    const loadObserver = FakeIntersectionObserver.instances.find(
      (observer) => observer.options?.rootMargin === "320px 320px",
    );
    let video = container.querySelector("video") as HTMLVideoElement;
    await act(async () => loadObserver?.emit({ isIntersecting: true, intersectionRatio: 0 }));
    await flush();
    await act(async () => video.dispatchEvent(new Event("error")));
    await flush();

    await act(async () =>
      root.render(<Harness videoUrl="/api/artifacts/gallery-covers/33333333-3333-4333-8333-333333333333/cover.mp4" />),
    );
    await flush();
    video = container.querySelector("video") as HTMLVideoElement;
    expect(video.src).toContain("33333333-3333-4333-8333-333333333333/cover.mp4");
    expect(container.querySelector("output")?.textContent).toBe("poster");
  });
});

test("galleryMediaUrl preserves the API prefix exactly once and rejects external origins", () => {
  expect(galleryMediaUrl("/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/cover.mp4")).not.toContain(
    "/api/api/",
  );
  expect(galleryMediaUrl("/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/cover.mp4")).toContain(
    "/api/artifacts/gallery-covers/22222222-2222-4222-8222-222222222222/cover.mp4",
  );
  expect(() => galleryMediaUrl("https://media.example/cover.mp4")).toThrow("same-origin");
});
