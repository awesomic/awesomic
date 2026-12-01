import { afterEach, describe, expect, mock, test } from "bun:test";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { deleteNativePushToken, saveNativePushToken } from "../native-push-tokens";

installStoragePolyfills();

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

describe("native push token API", () => {
  test("uses camelCase inputs and sends the exact sensitive POST and DELETE bodies", async () => {
    const calls: RequestInit[] = [];
    globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    await saveNativePushToken("token-a", true);
    await deleteNativePushToken("token-a");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.body).toBe('{"token":"token-a","hide_preview":true}');
    expect(calls[1]?.method).toBe("DELETE");
    expect(calls[1]?.body).toBe('{"token":"token-a"}');
  });
});
