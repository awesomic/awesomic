import { describe, expect, test } from "bun:test";
import { InvalidSandboxProxyOriginError, normalizeSandboxProxyOrigin } from "./sandbox-proxy-origin.ts";

describe("normalizeSandboxProxyOrigin", () => {
  test.each([
    ["https origin", "https://studio.example.test", "https://studio.example.test", "studio.example.test"],
    ["https trailing slash", "https://studio.example.test/", "https://studio.example.test", "studio.example.test"],
    ["localhost", "http://localhost:43127/", "http://localhost:43127", "localhost:43127"],
    ["IPv4", "http://127.0.0.1:43127", "http://127.0.0.1:43127", "127.0.0.1:43127"],
    ["IPv6", "http://[::1]:43127/", "http://[::1]:43127", "[::1]:43127"],
    [
      "Docker host",
      "http://host.docker.internal:43127/",
      "http://host.docker.internal:43127",
      "host.docker.internal:43127",
    ],
  ] as const)("normalizes %s", (_name, raw, origin, host) => {
    expect(normalizeSandboxProxyOrigin(raw)).toEqual({ origin, host });
  });

  test.each([
    ["missing", undefined],
    ["null", null],
    ["empty", ""],
    ["non-URL", "not a url"],
    ["unsupported protocol", "ftp://studio.example.test"],
    ["path", "https://studio.example.test/api"],
    ["query", "https://studio.example.test/?token=secret"],
    ["hash", "https://studio.example.test/#secret"],
    ["username", "https://user@studio.example.test"],
    ["password", "https://user:secret@studio.example.test"],
  ] as const)("rejects %s", (_name, raw) => {
    expect(() => normalizeSandboxProxyOrigin(raw)).toThrow(InvalidSandboxProxyOriginError);
  });
});
