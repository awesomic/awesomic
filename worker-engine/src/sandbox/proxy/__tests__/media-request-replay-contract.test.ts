import { expect, test } from "bun:test";
import {
  heldAnswerLost,
  isConnectionLostError,
  MEDIA_REQUEST_IN_PROGRESS,
  MEDIA_REQUEST_KEY_HEADER,
  MEDIA_REQUEST_KEY_HELD_HEADER,
  MEDIA_REQUEST_REPLAY_METHOD,
  MEDIA_REQUEST_RESULT_EXPIRED,
  MediaAnswerLostError,
  mediaRequestReplayErrorCode,
  parseMediaRequestKey,
} from "../media-request-replay-contract.ts";

test("wire names stay stable between the sandbox MCP bundles and the broker", () => {
  expect(MEDIA_REQUEST_KEY_HEADER).toBe("x-studio-media-request-key");
  // Every broker before this contract refuses a GET on a media create path: that is what keeps a replay unpaid.
  expect(MEDIA_REQUEST_REPLAY_METHOD).toBe("GET");
  expect(MEDIA_REQUEST_IN_PROGRESS).toBe("MEDIA_REQUEST_IN_PROGRESS");
  expect(MEDIA_REQUEST_RESULT_EXPIRED).toBe("MEDIA_REQUEST_RESULT_EXPIRED");
});

test("only a UUID is accepted as a request key", () => {
  expect(parseMediaRequestKey("0B0E6C2A-5D3F-4C8E-9A51-7F2D3E4B5C6D")).toBe("0b0e6c2a-5d3f-4c8e-9a51-7f2d3e4b5c6d");
  expect(parseMediaRequestKey(null)).toBeNull();
  expect(parseMediaRequestKey("")).toBeNull();
  expect(parseMediaRequestKey("../../x")).toBeNull();
  expect(parseMediaRequestKey("0b0e6c2a-5d3f-4c8e-9a51-7f2d3e4b5c6d:other")).toBeNull();
});

test("reads only the broker's own replay codes", () => {
  expect(mediaRequestReplayErrorCode({ error: { code: MEDIA_REQUEST_IN_PROGRESS } })).toBe(MEDIA_REQUEST_IN_PROGRESS);
  expect(mediaRequestReplayErrorCode({ error: { code: MEDIA_REQUEST_RESULT_EXPIRED } })).toBe(
    MEDIA_REQUEST_RESULT_EXPIRED,
  );
  expect(mediaRequestReplayErrorCode({ error: { code: 409 } })).toBeNull();
  expect(mediaRequestReplayErrorCode([])).toBeNull();
  expect(mediaRequestReplayErrorCode("MEDIA_REQUEST_IN_PROGRESS")).toBeNull();
});

test("a held answer is lost on a reset or the client's own timeout, and never without the broker's key-held header", () => {
  const held = { headers: new Headers({ [MEDIA_REQUEST_KEY_HELD_HEADER]: "1" }) };
  const timeout = new DOMException("The operation was aborted.", "AbortError");
  const reset = Object.assign(new TypeError("x"), { code: "ECONNRESET" });
  expect(heldAnswerLost(held, timeout)).toBeInstanceOf(MediaAnswerLostError);
  expect(heldAnswerLost(held, reset)).toBeInstanceOf(MediaAnswerLostError);
  expect(heldAnswerLost(held, new Error("OpenRouter API error (500): boom"))).toBeNull();
  expect(heldAnswerLost({ headers: new Headers() }, timeout)).toBeNull();
  expect(heldAnswerLost({ headers: new Headers() }, reset)).toBeNull();
});

test("a reset or closed socket is a lost connection; a timeout or HTTP error is not", () => {
  expect(isConnectionLostError(Object.assign(new TypeError("x"), { code: "ECONNRESET" }))).toBe(true);
  expect(isConnectionLostError(new TypeError("The socket connection was closed unexpectedly. For more"))).toBe(true);
  expect(isConnectionLostError(new Error("OpenRouter API error (500): boom"))).toBe(false);
  expect(isConnectionLostError(new DOMException("aborted", "AbortError"))).toBe(false);
  expect(isConnectionLostError(null)).toBe(false);
});
