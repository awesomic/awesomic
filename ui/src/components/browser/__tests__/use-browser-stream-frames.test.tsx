import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { encodeBrowserFrame } from "../../../lib/browser-contract";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { useBrowserStream } from "../use-browser-stream";
import { type MountedDom, mountDom, settle } from "./browser-test-kit";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";

/** The one socket the hook opens, driven by the test. */
class FakeSocket {
  static OPEN = 1;
  static last: FakeSocket | null = null;
  readyState = 0;
  binaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.last = this;
  }
  send() {}
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  frame(seq: number) {
    const bytes = encodeBrowserFrame(
      { seq, width: 1280, height: 800, ts: Date.now() },
      new Uint8Array([0xff, 0xd8, seq]),
    );
    this.onmessage?.({ data: bytes.buffer });
  }
}

const saved = {
  WebSocket: Object.getOwnPropertyDescriptor(globalThis, "WebSocket"),
  createImageBitmap: Object.getOwnPropertyDescriptor(globalThis, "createImageBitmap"),
};
let renders = 0;
const drawn: number[] = [];

function Harness() {
  renders += 1;
  useBrowserStream({
    projectId: P,
    tabId: T,
    enabled: true,
    sink: { draw: (bitmap) => drawn.push(bitmap.width) },
    onMessage: () => {},
  });
  return null;
}

describe("streaming frames", () => {
  let dom: MountedDom;

  beforeEach(() => {
    renders = 0;
    drawn.length = 0;
    Object.assign(globalThis, {
      WebSocket: FakeSocket,
      createImageBitmap: async () => ({ width: 1280, height: 800, close: () => {} }) as unknown as ImageBitmap,
    });
    dom = mountDom();
    // The stream URL is built from the page's address, which linkedom does not have.
    Object.defineProperty(window, "location", { configurable: true, value: { href: "http://localhost/tasks/x" } });
  });

  afterEach(async () => {
    await dom.unmount();
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  test("frames go to the canvas sink without re-rendering React after the first one", async () => {
    await dom.render(<Harness />);
    const socket = FakeSocket.last;
    if (!socket) throw new Error("no socket");
    socket.open();
    socket.frame(1);
    await settle();
    expect(drawn).toHaveLength(1);
    const afterFirstFrame = renders;

    for (let seq = 2; seq <= 30; seq += 1) {
      socket.frame(seq);
      await settle(2);
    }
    expect(drawn).toHaveLength(30);
    expect(renders).toBe(afterFirstFrame);
  });
});
