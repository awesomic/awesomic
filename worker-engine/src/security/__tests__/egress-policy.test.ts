import { describe, expect, test } from "bun:test";
import { isReservedIp, validatePushEndpointUrl, validateRemoteMcpUrl } from "../egress-policy.ts";

describe("validatePushEndpointUrl", () => {
  test("accepts canonical endpoints from every supported push service", () => {
    for (const endpoint of [
      "https://updates.push.services.mozilla.com/wpush/v2/fake-token",
      "https://fcm.googleapis.com/fcm/send/fake-token",
      "https://jmt17.google.com/fcm/send/fake-token",
      "https://wns2-db5p.notify.windows.com/w/?token=fake",
      "https://web.push.apple.com/QFakeToken",
    ]) {
      expect(validatePushEndpointUrl(endpoint)).toMatchObject({ ok: true });
    }
  });

  test("rejects adversarial lookalikes and unsafe URL forms", () => {
    for (const endpoint of [
      "http://fcm.googleapis.com/fcm/send/fake",
      "https://user:pass@fcm.googleapis.com/fcm/send/fake",
      "https://fcm.googleapis.com:444/fcm/send/fake",
      "https://fcm.googleapis.com/fcm/send/fake#fragment",
      "https://evilfcm.googleapis.com/fake",
      "https://eviljmt17.google.com/fake",
      "https://jmt17.google.com.evil.test/fake",
      "https://fcm.googleapis.com.evil.test/fake",
      "https://fcm.googleapis.com./fake",
      "https://fcm。googleapis.com/fake",
      "https://fcm.googleapis.com\\@evil.test/fake",
      "https://fcm%2egoogleapis.com/fake",
      "https://push.services.mozilla.com/fake",
      "https://notify.windows.com/fake",
      "https://x.notify.windows.com.evil.test/fake",
      "https://localhost/fake",
      "https://169.254.169.254/latest/meta-data",
      "https://2852039166/latest/meta-data",
      "https://[::1]/fake",
      "https://[::ffff:169.254.169.254]/fake",
      "https://fcm.googleapis.com/%zz",
      "not a url",
      `https://fcm.googleapis.com/${"x".repeat(2048)}`,
    ]) {
      expect(validatePushEndpointUrl(endpoint).ok).toBe(false);
    }
  });
});

describe("validateRemoteMcpUrl", () => {
  test("allows HTTPS public endpoints inside the allowlist", () => {
    expect(validateRemoteMcpUrl("https://app.tryordinal.com/mcp", ["tryordinal.com"])).toMatchObject({
      ok: true,
      hostname: "app.tryordinal.com",
    });
  });

  test("blocks localhost, private ranges, metadata IPs, IPv4-mapped IPv6, and non-HTTPS", () => {
    expect(validateRemoteMcpUrl("http://example.com/mcp").reason).toBe("https_required");
    expect(validateRemoteMcpUrl("https://localhost/mcp").reason).toBe("localhost_blocked");
    expect(validateRemoteMcpUrl("https://10.0.0.5/mcp").reason).toBe("private_ip_blocked");
    expect(validateRemoteMcpUrl("https://169.254.169.254/latest").reason).toBe("private_ip_blocked");
    expect(validateRemoteMcpUrl("https://[::ffff:127.0.0.1]/mcp").reason).toBe("private_ip_blocked");
    expect(validateRemoteMcpUrl("https://[fd00::1]/mcp").reason).toBe("private_ip_blocked");
  });

  test("enforces optional domain allowlists", () => {
    expect(validateRemoteMcpUrl("https://evil.example/mcp", ["tryordinal.com"])).toMatchObject({
      ok: false,
      reason: "domain_not_allowed",
    });
  });
});

describe("isReservedIp — shared SSRF classifier", () => {
  test("rejects loopback / private / link-local ranges", () => {
    for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254"]) {
      expect(isReservedIp(ip)).toBe(true);
    }
  });

  test("rejects the ranges browser-utils' old classifier missed (SSRF-1)", () => {
    // cloud IMDS, CGNAT, 0.0.0.0/8, multicast/reserved — all were `false` before.
    for (const ip of ["100.100.100.200", "100.64.0.1", "0.1.2.3", "224.0.0.1", "240.0.0.1"]) {
      expect(isReservedIp(ip)).toBe(true);
    }
  });

  test("rejects reserved IPv6 incl. IPv4-mapped, ULA, link-local, loopback, NAT64, 6to4", () => {
    for (const ip of [
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "::ffff:a9fe:a9fe", // IPv4-mapped IMDS (compressed hex)
      "fc00::1",
      "fd00::1",
      "fe80::1",
      "[::1]",
      "64:ff9b::a9fe:a9fe", // NAT64 well-known prefix embedding IMDS 169.254.169.254
      "2002:a9fe:a9fe::", // 6to4 embedding IMDS
    ]) {
      expect(isReservedIp(ip)).toBe(true);
    }
  });

  test("fails closed on a non-IP / malformed value", () => {
    expect(isReservedIp("not-an-ip")).toBe(true);
    expect(isReservedIp("999.1.1.1")).toBe(true);
  });

  test("allows genuine public addresses (no over-block)", () => {
    for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "2606:4700:4700::1111"]) {
      expect(isReservedIp(ip)).toBe(false);
    }
  });
});

test("public-media egress excludes benchmark, documentation and embedded/special IPv6 ranges", () => {
  for (const ip of [
    "192.0.0.8",
    "192.0.2.1",
    "192.88.99.1",
    "198.18.0.1",
    "198.19.255.255",
    "198.51.100.1",
    "203.0.113.1",
    "2001::a9fe:a9fe",
    "2001:2::1",
    "2001:db8::1",
    "3fff::1",
    "0:0:0:0:0:0:7f00:1",
  ])
    expect(isReservedIp(ip)).toBe(true);
});

test("scoped IPv6 literals fail closed without throwing across every SSRF consumer", () => {
  for (const ip of ["fe80::1%eth0", "::1%lo0", "2606:4700::1%eth0"]) expect(isReservedIp(ip)).toBe(true);
});
