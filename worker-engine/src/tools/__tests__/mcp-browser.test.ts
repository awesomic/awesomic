import { beforeEach, describe, expect, it, mock } from "bun:test";
import { fileURLToPath } from "node:url";
import { isPrivateIp, sanitizeHtml, validateResolvedUrl, validateUrl } from "../browser-utils.js";

// Mock dns.lookup so tests don't make real DNS queries. browser-utils now
// resolves BOTH address families via promises.lookup({ all: true }) and runs
// each through the shared reserved-IP classifier.
const mockLookup = mock(() => Promise.resolve([{ address: "93.184.216.34", family: 4 }]));
mock.module("node:dns", () => ({
  promises: { lookup: mockLookup },
}));

describe("isPrivateIp", () => {
  it("returns true for loopback 127.0.0.1", () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
  });

  it("returns true for 10.x.x.x (RFC 1918)", () => {
    expect(isPrivateIp("10.0.0.1")).toBe(true);
  });

  it("returns true for 172.16.0.1 (RFC 1918 lower bound)", () => {
    expect(isPrivateIp("172.16.0.1")).toBe(true);
  });

  it("returns true for 172.31.255.255 (RFC 1918 upper bound)", () => {
    expect(isPrivateIp("172.31.255.255")).toBe(true);
  });

  it("returns false for 172.15.0.1 (below RFC 1918 range)", () => {
    expect(isPrivateIp("172.15.0.1")).toBe(false);
  });

  it("returns true for 192.168.1.1", () => {
    expect(isPrivateIp("192.168.1.1")).toBe(true);
  });

  it("returns true for link-local 169.254.1.1", () => {
    expect(isPrivateIp("169.254.1.1")).toBe(true);
  });

  it("returns false for public IP 8.8.8.8", () => {
    expect(isPrivateIp("8.8.8.8")).toBe(false);
  });

  it("returns false for public IP 1.1.1.1", () => {
    expect(isPrivateIp("1.1.1.1")).toBe(false);
  });

  it("returns true for malformed IP (not 4 octets)", () => {
    expect(isPrivateIp("abc")).toBe(true);
  });
});

describe("sanitizeHtml", () => {
  it("strips <script> tags and their content", () => {
    const input = '<div>Hello</div><script>alert("xss")</script><p>World</p>';
    const result = sanitizeHtml(input);
    expect(result).toBe("<div>Hello</div><p>World</p>");
    expect(result).not.toContain("script");
  });

  it("strips <iframe> tags and their content", () => {
    const input = '<div>Hello</div><iframe src="http://evil.com"></iframe>';
    const result = sanitizeHtml(input);
    expect(result).toBe("<div>Hello</div>");
    expect(result).not.toContain("iframe");
  });

  it("strips <noscript> tags and their content", () => {
    const input = "<noscript>Enable JS</noscript><p>Content</p>";
    const result = sanitizeHtml(input);
    expect(result).toBe("<p>Content</p>");
  });

  it("strips tracking pixel images", () => {
    const input = '<p>Text</p><img src="https://cdn.example.com/tracking/pixel.gif" />';
    const result = sanitizeHtml(input);
    expect(result).toBe("<p>Text</p>");
    expect(result).not.toContain("img");
  });

  it("strips beacon images", () => {
    const input = '<img src="https://example.com/beacon.png" /><p>OK</p>';
    const result = sanitizeHtml(input);
    expect(result).toBe("<p>OK</p>");
  });

  it("strips analytics images", () => {
    const input = '<img src="https://example.com/analytics/collect" /><div>Data</div>';
    const result = sanitizeHtml(input);
    expect(result).toBe("<div>Data</div>");
  });

  it("preserves normal <div> and <p> elements", () => {
    const input = "<div><p>Hello world</p></div>";
    const result = sanitizeHtml(input);
    expect(result).toBe("<div><p>Hello world</p></div>");
  });

  it("preserves normal <img> tags without tracking keywords", () => {
    const input = '<img src="https://example.com/photo.jpg" />';
    const result = sanitizeHtml(input);
    expect(result).toBe('<img src="https://example.com/photo.jpg" />');
  });
});

describe("validateUrl", () => {
  beforeEach(() => {
    mockLookup.mockReset();
    mockLookup.mockImplementation(() => Promise.resolve([{ address: "93.184.216.34", family: 4 }]));
  });

  it("throws for http:// URLs", async () => {
    await expect(validateUrl("http://example.com")).rejects.toThrow("Blocked URL scheme");
  });

  it("throws for file:// URLs", async () => {
    await expect(validateUrl("file:///etc/passwd")).rejects.toThrow("Blocked URL scheme");
  });

  it("throws for data: URLs", async () => {
    await expect(validateUrl("data:text/html,<h1>hi</h1>")).rejects.toThrow("Blocked URL scheme");
  });

  it("throws for javascript: URLs", async () => {
    await expect(validateUrl("javascript:alert(1)")).rejects.toThrow("Blocked URL scheme");
  });

  it("throws for ftp:// URLs (not https)", async () => {
    await expect(validateUrl("ftp://example.com")).rejects.toThrow("Only https:// URLs are allowed");
  });

  it("does not throw for valid https:// URL with public IP", async () => {
    await expect(validateUrl("https://example.com")).resolves.toBeUndefined();
  });

  it("throws when hostname resolves to a private IP", async () => {
    mockLookup.mockImplementation(() => Promise.resolve([{ address: "10.0.0.1", family: 4 }]));
    await expect(validateUrl("https://internal.example.com")).rejects.toThrow("resolves to private IP");
  });

  it("throws when hostname resolves to cloud-metadata 100.100.100.200 (SSRF-1)", async () => {
    mockLookup.mockImplementation(() => Promise.resolve([{ address: "100.100.100.200", family: 4 }]));
    await expect(validateUrl("https://evil.example.com")).rejects.toThrow("resolves to private IP");
  });

  it("throws for CGNAT / 0.0.0.0-8 / multicast resolutions (SSRF-1)", async () => {
    for (const ip of ["100.64.0.1", "0.1.2.3", "224.0.0.1"]) {
      mockLookup.mockImplementation(() => Promise.resolve([{ address: ip, family: 4 }]));
      await expect(validateUrl("https://evil.example.com")).rejects.toThrow("resolves to private IP");
    }
  });

  it("throws when a dual-stack host has a reserved AAAA address (SSRF-2)", async () => {
    mockLookup.mockImplementation(() =>
      Promise.resolve([
        { address: "8.8.8.8", family: 4 },
        { address: "::1", family: 6 },
      ]),
    );
    await expect(validateUrl("https://dual.example.com")).rejects.toThrow("resolves to private IP");
  });

  it("throws for IPv6 loopback in hostname", async () => {
    await expect(validateUrl("https://[::1]/")).rejects.toThrow("Loopback addresses are not allowed");
  });
});

describe("validateResolvedUrl", () => {
  beforeEach(() => {
    mockLookup.mockReset();
    mockLookup.mockImplementation(() => Promise.resolve([{ address: "93.184.216.34", family: 4 }]));
  });

  it("throws for non-HTTPS redirect", async () => {
    await expect(validateResolvedUrl("http://example.com/page")).rejects.toThrow("Page redirected to non-HTTPS URL");
  });

  it("throws for redirect to loopback", async () => {
    await expect(validateResolvedUrl("https://[::1]/")).rejects.toThrow("Page redirected to loopback address");
  });

  it("throws when redirected hostname resolves to private IP", async () => {
    mockLookup.mockImplementation(() => Promise.resolve([{ address: "192.168.1.1", family: 4 }]));
    await expect(validateResolvedUrl("https://internal.corp/secret")).rejects.toThrow("resolves to private IP");
  });

  it("does not throw for valid https resolved URL", async () => {
    await expect(validateResolvedUrl("https://example.com/page")).resolves.toBeUndefined();
  });
});

describe("MCP browser process lifecycle", () => {
  const captureStartup = (stderr: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let output = "";
    let startupSeen = false;
    let resolveStartup!: () => void;
    let rejectStartup!: (error: Error) => void;
    const startup = new Promise<void>((resolve, reject) => {
      resolveStartup = resolve;
      rejectStartup = reject;
    });
    const done = (async () => {
      const reader = stderr.getReader();
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        output += decoder.decode(chunk.value, { stream: true });
        if (!startupSeen && output.includes("MCP Browser server started on stdio")) {
          startupSeen = true;
          resolveStartup();
        }
      }
      output += decoder.decode();
      if (!startupSeen) rejectStartup(new Error(`MCP browser exited before startup:\n${output}`));
      return output;
    })();
    return { startup, done };
  };

  it("closes cleanly when its stdio client reaches EOF", async () => {
    const workerRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const proc = Bun.spawn([process.execPath, "run", "src/tools/mcp-browser.ts"], {
      cwd: workerRoot,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = captureStartup(proc.stderr);
    let exited = false;
    const exit = proc.exited.then((code) => {
      exited = true;
      return code;
    });
    try {
      await expect(
        Promise.race([
          stderr.startup.then(() => "started" as const),
          Bun.sleep(5_000).then(() => "timed_out" as const),
        ]),
      ).resolves.toBe("started");
      expect(exited).toBe(false);
      proc.stdin.end();

      const outcome = await Promise.race([
        exit.then((code) => ({ code, timedOut: false })),
        Bun.sleep(5_000).then(() => ({ code: null, timedOut: true })),
      ]);
      expect(outcome).toEqual({ code: 0, timedOut: false });
      expect(await stderr.done).toContain("MCP Browser server started on stdio");
    } finally {
      if (!exited) proc.kill("SIGKILL");
      await exit;
      await stderr.done.catch(() => "");
    }
  });

  for (const cleanupOutcome of ["failed", "timed_out"] as const) {
    it(`exits non-zero when terminal Chromium cleanup reports ${cleanupOutcome}`, async () => {
      const workerRoot = fileURLToPath(new URL("../../..", import.meta.url));
      const preload = fileURLToPath(new URL("./fixtures/mcp-browser-cleanup-preload.ts", import.meta.url));
      const proc = Bun.spawn([process.execPath, "run", "--preload", preload, "src/tools/mcp-browser.ts"], {
        cwd: workerRoot,
        env: { ...process.env, MCP_BROWSER_TEST_CLEANUP_OUTCOME: cleanupOutcome },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const stderr = captureStartup(proc.stderr);
      let exited = false;
      const exit = proc.exited.then((code) => {
        exited = true;
        return code;
      });
      try {
        await expect(
          Promise.race([
            stderr.startup.then(() => "started" as const),
            Bun.sleep(5_000).then(() => "timed_out" as const),
          ]),
        ).resolves.toBe("started");
        expect(exited).toBe(false);
        proc.stdin.end();

        const outcome = await Promise.race([
          exit.then((code) => ({ code, timedOut: false })),
          Bun.sleep(5_000).then(() => ({ code: null, timedOut: true })),
        ]);
        expect(outcome).toEqual({ code: 1, timedOut: false });
        const stderrOutput = await stderr.done;
        expect(stderrOutput).toContain("MCP Browser server started on stdio");
        expect(stderrOutput).toContain(`MCP_BROWSER_TEST_CLOSE:${cleanupOutcome}`);
      } finally {
        if (!exited) proc.kill("SIGKILL");
        await exit;
        await stderr.done.catch(() => "");
      }
    });
  }

  it("routes every page-screenshot context close through the bounded cleanup owner", async () => {
    const source = await Bun.file(new URL("../page-screenshot.ts", import.meta.url)).text();
    expect(source).toContain("cleanupPlaywrightContext({");
    expect(source).toContain("sharedBrowser.invalidate(browser)");
    expect(source).not.toContain("await context?.close()");
  });
});
