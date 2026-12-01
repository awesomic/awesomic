import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { defaultSessionProbeRequest, defaultSseUrl } from "../agent-session-sse-url";

beforeEach(() => {
  Object.defineProperty(globalThis, "window", {
    value: { location: { origin: "http://localhost:3200" } },
    configurable: true,
  });
});

afterEach(() => {
  // @ts-expect-error happy-dom-free reset
  delete globalThis.window;
});

describe("defaultSseUrl", () => {
  test("omits after_seq on a fresh connection (seq 0)", () => {
    const url = new URL(defaultSseUrl("abc", null, 0));
    expect(url.pathname).toBe("/api/agent/sessions/abc/events");
    expect(url.searchParams.has("after_seq")).toBe(false);
  });

  test("carries the resume point as after_seq when reconnecting", () => {
    const url = new URL(defaultSseUrl("abc", null, 42));
    expect(url.searchParams.get("after_seq")).toBe("42");
  });

  test("forwards the access token and the resume point together", () => {
    const url = new URL(defaultSseUrl("abc", "tok-1", 7));
    expect(url.searchParams.get("access_token")).toBe("tok-1");
    expect(url.searchParams.get("after_seq")).toBe("7");
  });

  test("encodes the session id", () => {
    const url = new URL(defaultSseUrl("a/b c", null, 0));
    expect(url.pathname).toBe("/api/agent/sessions/a%2Fb%20c/events");
  });
});

describe("defaultSessionProbeRequest", () => {
  test("probes the session's cheap project read, never the events stream", () => {
    const url = new URL(defaultSessionProbeRequest("abc", "tok-1").url);
    expect(url.pathname).toBe("/api/agent/sessions/abc/project");
    expect(url.searchParams.has("after_seq")).toBe(false);
  });

  test("sends the token as a bearer header, never in the JSON route's query", () => {
    const request = defaultSessionProbeRequest("abc", "tok-1");
    expect(new URL(request.url).searchParams.has("access_token")).toBe(false);
    expect(request.headers).toEqual({ Authorization: "Bearer tok-1" });
  });

  test("sends no auth header without a token", () => {
    expect(defaultSessionProbeRequest("abc", null).headers).toEqual({});
  });
});
