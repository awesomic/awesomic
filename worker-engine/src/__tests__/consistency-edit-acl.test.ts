import { describe, expect, test } from "bun:test";
import { isPrivateIp, validateUrl } from "../tools/browser-utils.ts";

describe("Req 8.3 URL/private-network validation (browser + link tools)", () => {
  test("rejects RFC 1918 ranges + loopback + link-local", () => {
    expect(isPrivateIp("10.0.0.1")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("192.168.0.1")).toBe(true);
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
  });

  test("rejects malformed IPs defensively", () => {
    expect(isPrivateIp("not-an-ip")).toBe(true);
    expect(isPrivateIp("garbage")).toBe(true);
  });

  test("validateUrl rejects http://, file://, javascript:, data:", async () => {
    for (const blocked of [
      "http://example.com",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      await expect(validateUrl(blocked)).rejects.toThrow(/scheme|https/i);
    }
  });

  test("validateUrl rejects IPv6 loopback in hostname", async () => {
    await expect(validateUrl("https://[::1]/admin")).rejects.toThrow(/loopback|::1|hostname|resolves|HTTPS|https/i);
  });
});
