import type { Readable } from "node:stream";

/**
 * Wrap a Node readable as a web ReadableStream that is safe when the consumer
 * goes away early.
 *
 * `Readable.toWeb` in Bun keeps pushing `data` events into the web controller
 * after the response body was cancelled (a browser aborting a preview or font
 * request), which throws an uncaught `ERR_INVALID_STATE: Controller is already
 * closed` and takes the whole worker process down. This adapter is pull-based:
 * it reads one chunk only when the consumer asks for it, and a cancel destroys
 * the Node stream (closing its file descriptor) instead of leaving it flowing.
 */
export function nodeReadableToWeb(stream: Readable): ReadableStream<Uint8Array> {
  const chunks = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await chunks.next();
        if (done) {
          controller.close();
          return;
        }
        controller.enqueue(typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value));
      } catch (error) {
        stream.destroy();
        controller.error(error);
      }
    },
    cancel() {
      stream.destroy();
    },
  });
}
