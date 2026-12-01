import { describe, expect, test } from "bun:test";
import { GalleryVideoPlaybackCoordinator } from "../gallery-video-playback";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function deferred(): { promise: Promise<void>; resolve: () => void; reject: () => void } {
  let resolve!: () => void;
  let reject!: () => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("GalleryVideoPlaybackCoordinator", () => {
  test("release cancels admitted callbacks before their deferred invocation", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(2);
    const started: string[] = [];
    for (const kind of ["load", "start"] as const) {
      coordinator.schedule(kind, kind, async () => {
        started.push(kind);
      });
      coordinator.release(kind);
    }
    await flush();
    expect(started).toEqual([]);
    expect(coordinator.snapshot()).toEqual({ activeOperations: 0, queuedOperations: 0, playing: 0 });
  });

  test("stop cancels an admitted start before its deferred invocation", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(1);
    let started = false;
    coordinator.schedule("card", "start", async () => {
      started = true;
    });
    coordinator.stop("card");
    await flush();
    expect(started).toBe(false);
    expect(coordinator.snapshot().playing).toBe(0);
  });

  test("effect cleanup cancels an admitted operation without retaining a playing slot", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(1);
    let started = false;
    const cancel = coordinator.schedule("card", "start", async () => {
      started = true;
    });
    cancel();
    await flush();
    expect(started).toBe(false);
    expect(coordinator.snapshot()).toEqual({ activeOperations: 0, queuedOperations: 0, playing: 0 });
  });

  test("admits at most two concurrent loads or starts", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(2);
    const gates = [deferred(), deferred(), deferred()];
    const started: string[] = [];
    gates.forEach((gate, index) => {
      coordinator.schedule(`card-${index}`, "load", async () => {
        started.push(`card-${index}`);
        await gate.promise;
      });
    });
    await flush();

    expect(started).toEqual(["card-0", "card-1"]);
    expect(coordinator.snapshot()).toEqual({ activeOperations: 2, queuedOperations: 1, playing: 0 });

    gates[0]?.resolve();
    await flush();
    expect(started).toEqual(["card-0", "card-1", "card-2"]);
    gates[1]?.resolve();
    gates[2]?.resolve();
  });

  test("every visible cover gets a playing slot, admitted two operations at a time", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(2);
    const gates = Array.from({ length: 5 }, deferred);
    const started: string[] = [];
    gates.forEach((gate, index) => {
      coordinator.schedule(`card-${index}`, "start", async () => {
        started.push(`card-${index}`);
        await gate.promise;
      });
    });
    await flush();
    expect(started).toEqual(["card-0", "card-1"]);
    expect(coordinator.snapshot()).toEqual({ activeOperations: 2, queuedOperations: 3, playing: 2 });

    for (const gate of gates) gate.resolve();
    await flush();
    await flush();
    await flush();
    expect(started).toHaveLength(5);
    expect(coordinator.snapshot()).toEqual({ activeOperations: 0, queuedOperations: 0, playing: 5 });
  });

  test("failed play releases its reserved slot and out-of-range release cancels queued work", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(1);
    coordinator.schedule("failed", "start", async () => {
      throw new Error("autoplay denied");
    });
    coordinator.schedule("next", "start", async () => {});
    const cancelled = deferred();
    coordinator.schedule("outside", "load", () => cancelled.promise);
    coordinator.release("outside");
    await flush();
    await flush();

    expect(coordinator.snapshot().playing).toBe(1);
    expect(coordinator.snapshot().queuedOperations).toBe(0);
  });

  test("bounds a 48-card gallery to two concurrent network operations while all of them play", async () => {
    const loads = new GalleryVideoPlaybackCoordinator(2);
    const gates = Array.from({ length: 48 }, deferred);
    gates.forEach((gate, index) => {
      loads.schedule(`load-${index}`, "load", () => gate.promise);
    });
    await flush();
    expect(loads.snapshot()).toEqual({ activeOperations: 2, queuedOperations: 46, playing: 0 });
    gates.forEach((gate) => {
      gate.resolve();
    });
    await flush();
    await flush();

    const starts = new GalleryVideoPlaybackCoordinator(2);
    for (let index = 0; index < 48; index += 1) {
      starts.schedule(`play-${index}`, "start", async () => {});
    }
    await flush();
    await flush();
    expect(starts.snapshot().playing).toBe(48);
    expect(starts.snapshot().queuedOperations).toBe(0);
  });

  test("a rapid URL replacement can reschedule after releasing the old owner operation", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(2);
    const old = deferred();
    let newestStarted = false;
    coordinator.schedule("card", "load", () => old.promise);
    coordinator.release("card");
    coordinator.schedule("card", "load", async () => {
      newestStarted = true;
    });
    old.resolve();
    await flush();

    expect(newestStarted).toBe(true);
  });

  test("a stale rejected start cannot release the replacement player's slot", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(2);
    const old = deferred();
    coordinator.schedule("card", "start", () => old.promise);
    await flush();
    coordinator.release("card");
    coordinator.schedule("card", "start", async () => {});
    old.reject();
    await flush();
    await flush();

    expect(coordinator.snapshot().playing).toBe(1);
  });

  test("startNow reserves a slot and invokes play synchronously in the caller gesture", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(1);
    let insideGesture = true;
    let observedInsideGesture = false;

    const admitted = coordinator.startNow("card", async () => {
      observedInsideGesture = insideGesture;
    });
    insideGesture = false;
    await flush();

    expect(admitted).toBe(true);
    expect(observedInsideGesture).toBe(true);
    expect(coordinator.snapshot().playing).toBe(1);
  });

  test("a rejected repeated gesture cannot stop a replacement cover", async () => {
    const coordinator = new GalleryVideoPlaybackCoordinator(2);
    const repeated = deferred();
    coordinator.startNow("card", async () => {});
    await flush();
    coordinator.startNow("card", () => repeated.promise);
    coordinator.release("card");
    coordinator.startNow("card", async () => {});
    repeated.reject();
    await flush();
    expect(coordinator.snapshot().playing).toBe(1);
  });
});
