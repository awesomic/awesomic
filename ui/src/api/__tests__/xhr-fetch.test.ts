import { afterEach, describe, expect, test } from "bun:test";
import { xhrFetch } from "../xhr-fetch";

const originalXhr = globalThis.XMLHttpRequest;
afterEach(() => {
  if (originalXhr) globalThis.XMLHttpRequest = originalXhr;
  else delete (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest;
});

/** An XMLHttpRequest whose outcome each test scripts. */
function installXhr(outcome: (xhr: FakeXhr) => void) {
  class Scripted extends FakeXhr {
    override send(body: unknown) {
      this.body = body;
      queueMicrotask(() => outcome(this));
    }
  }
  globalThis.XMLHttpRequest = Scripted as unknown as typeof XMLHttpRequest;
}

class FakeXhr {
  upload: { onprogress: unknown } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  withCredentials = false;
  status = 0;
  statusText = "";
  responseText = "";
  body: unknown = null;
  aborted = false;
  headers = "";
  open() {}
  setRequestHeader() {}
  getAllResponseHeaders() {
    return this.headers;
  }
  send(_body: unknown) {}
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}

const init = (signal = new AbortController().signal) => ({
  method: "POST",
  headers: {},
  credentials: "include" as const,
  signal,
});

describe("xhrFetch", () => {
  test("answers a Response with the status, headers and body the server sent", async () => {
    installXhr((xhr) => {
      xhr.status = 422;
      xhr.headers = "Content-Type: application/json\r\nRetry-After: 3\r\n";
      xhr.responseText = '{"reason":"No"}';
      xhr.onload?.();
    });
    const response = await xhrFetch("/api/x", init(), () => {});
    expect(response.status).toBe(422);
    expect(response.ok).toBe(false);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("retry-after")).toBe("3");
    expect(await response.json()).toEqual({ reason: "No" });
  });

  test("a status that carries no body answers an empty Response", async () => {
    installXhr((xhr) => {
      xhr.status = 204;
      xhr.onload?.();
    });
    const response = await xhrFetch("/api/x", init(), () => {});
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  test("no answer at all fails the way fetch fails, so the caller reads it as the connection", async () => {
    installXhr((xhr) => xhr.onerror?.());
    await expect(xhrFetch("/api/x", init(), () => {})).rejects.toBeInstanceOf(TypeError);
  });

  test("an abort cancels the upload and rejects with the signal's reason", async () => {
    let started: FakeXhr | null = null;
    installXhr((xhr) => {
      started = xhr;
    });
    const controller = new AbortController();
    const sending = xhrFetch("/api/x", init(controller.signal), () => {});
    await Promise.resolve();
    const reason = new DOMException("Timed out", "AbortError");
    controller.abort(reason);
    await expect(sending).rejects.toBe(reason);
    expect((started as FakeXhr | null)?.aborted).toBe(true);
  });
});
