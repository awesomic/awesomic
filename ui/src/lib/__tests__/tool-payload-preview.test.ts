import { describe, expect, test } from "bun:test";
import {
  previewToolScalar,
  projectToolPayload,
  TOOL_PAYLOAD_MAX_CARD_CHARS,
  TOOL_PAYLOAD_MAX_CHARS,
  TOOL_PAYLOAD_MAX_DEPTH,
  TOOL_PAYLOAD_MAX_ITEMS,
  TOOL_PAYLOAD_MAX_KEYS,
  TOOL_PAYLOAD_MAX_LINES,
  TOOL_PAYLOAD_MAX_PROJECTED_NODES,
} from "../tool-payload-preview";

const PRIVATE_KEY_BEGIN = ["-----BEGIN", " PRIVATE KEY-----"].join("");
const PRIVATE_KEY_END = ["-----END", " PRIVATE KEY-----"].join("");

describe("projectToolPayload", () => {
  test("redacts hostile secrets while preserving exact paths and inert code", () => {
    const payload: Record<string, unknown> = {
      api_key: "sk-secret-value",
      apiKey: "sk-camel-api",
      accessToken: "camel-access",
      clientSecret: "camel-client",
      privateKey: "camel-private",
      refreshToken: "camel-refresh",
      anthropic_api_key: "anthropic-secret",
      openai_api_key: "openai-secret",
      aws_secret_access_key: "aws-secret",
      webhook_secret: "webhook-value",
      github_token: "github-value",
      private_token: "private-value",
      sessionToken: "session-value",
      authorization: "Bearer abc.def.ghi",
      pem: `${PRIVATE_KEY_BEGIN}\nprivate\n${PRIVATE_KEY_END}`,
      path: "/app/worker-engine/artifacts/123e4567-e89b-12d3-a456-426614174000/slides/slide-01/index.html",
      canonicalPath: "/vercel/sandbox/artifacts/projects/123e4567-e89b-42d3-a456-426614174000/deck/slide-1.html",
      providerState: "/vercel/sandbox/artifacts/projects/123e4567-e89b-42d3-a456-426614174000/.codex/session.jsonl",
      ordinary: { tokenCount: 42, monkey: "banana" },
      html: '<script>alert("x")</script><img src=x onerror=alert(1)>',
      css: "background-image:url(javascript:alert(1))",
      filename: '"><img src=x onerror=alert(2)>.html',
      nested: {},
    };
    let cursor = payload.nested as Record<string, unknown>;
    for (let depth = 0; depth < TOOL_PAYLOAD_MAX_DEPTH + 3; depth += 1) {
      cursor.next = {};
      cursor = cursor.next as Record<string, unknown>;
    }
    cursor.loop = payload;

    const preview = projectToolPayload(payload, { toolName: "writeToolCall", section: "input" });

    expect(preview.text).toContain("<script>");
    expect(preview.text).not.toContain("sk-secret-value");
    expect(preview.text).not.toContain("sk-camel-api");
    expect(preview.text).not.toContain("camel-access");
    expect(preview.text).not.toContain("camel-client");
    expect(preview.text).not.toContain("camel-private");
    expect(preview.text).not.toContain("camel-refresh");
    expect(preview.text).not.toContain("anthropic-secret");
    expect(preview.text).not.toContain("openai-secret");
    expect(preview.text).not.toContain("aws-secret");
    expect(preview.text).not.toContain("webhook-value");
    expect(preview.text).not.toContain("github-value");
    expect(preview.text).not.toContain("private-value");
    expect(preview.text).not.toContain("session-value");
    expect(preview.text).not.toContain("abc.def.ghi");
    expect(preview.text).not.toContain("PRIVATE KEY");
    expect(preview.text).toContain(
      "/app/worker-engine/artifacts/123e4567-e89b-12d3-a456-426614174000/slides/slide-01/index.html",
    );
    expect(preview.text).toContain(
      "/vercel/sandbox/artifacts/projects/123e4567-e89b-42d3-a456-426614174000/deck/slide-1.html",
    );
    expect(preview.text).toContain(
      "/vercel/sandbox/artifacts/projects/123e4567-e89b-42d3-a456-426614174000/.codex/session.jsonl",
    );
    expect(preview.text).not.toContain("[internal path hidden]");
    expect(preview.text).toContain('"tokenCount": 42');
    expect(preview.text).toContain('"monkey": "banana"');
    expect(preview.text).toContain("javascript:alert(1)");
    expect(preview.text).toContain("<img src=x onerror=alert(2)>");
    expect(preview.redacted).toBe(true);
    expect(preview.truncated).toBe(true);
  });

  test("redacts an oversized PEM block even when projection truncates before its end marker", () => {
    const preview = projectToolPayload(`${PRIVATE_KEY_BEGIN}\n${"private-material".repeat(1_300)}`, {
      toolName: "Read",
      section: "result",
    });

    expect(preview.text).not.toContain("PRIVATE KEY");
    expect(preview.text).not.toContain("private-material");
    expect(preview.redacted).toBe(true);
    expect(preview.truncated).toBe(true);
  });

  test("redacts plural secret-key names without over-redacting ordinary plural data", () => {
    const pluralSecrets = {
      secrets: "raw-secrets",
      apiKeys: ["raw-api-key"],
      passwords: "raw-passwords",
      clientSecrets: "raw-client-secrets",
      refreshTokens: "raw-refresh-tokens",
      accessTokens: "raw-access-tokens",
      privateKeys: "raw-private-keys",
      tokenCounts: [1, 2],
      monkeys: ["banana"],
    };

    const preview = projectToolPayload(pluralSecrets, { toolName: "mystery", section: "result" });

    for (const value of Object.values(pluralSecrets).flat()) {
      if (typeof value === "string" && value.startsWith("raw-")) expect(preview.text).not.toContain(value);
    }
    expect(preview.text).toContain('"tokenCounts"');
    expect(preview.text).toContain('"monkeys"');
    expect(preview.redacted).toBe(true);
  });

  test("preserves common runtime roots and URLs", () => {
    const auditUrl =
      "https://example.com/workspace/src/app.ts?next=/workspace/private/file.ts&log=/app/worker-engine/debug.log#trace=/workspace/final.txt";
    const preview = projectToolPayload(
      {
        workspace: "/workspace/src/app.ts",
        conductor: "/Users/alice/conductor/workspaces/somic/paramaribo-v1/ui/src/App.tsx",
        home: "/home/agent/project/README.md",
        root: "/root/project/package.json",
        tmp: "/tmp/task/output.txt",
        var: "/var/task/index.ts",
        privateVar: "/private/var/folders/aa/bb/T/run/log.txt",
        url: auditUrl,
      },
      { toolName: "Read", section: "result" },
    );
    const parsed = JSON.parse(preview.text) as Record<string, string>;
    expect(parsed).toEqual({
      workspace: "/workspace/src/app.ts",
      conductor: "/Users/alice/conductor/workspaces/somic/paramaribo-v1/ui/src/App.tsx",
      home: "/home/agent/project/README.md",
      root: "/root/project/package.json",
      tmp: "/tmp/task/output.txt",
      var: "/var/task/index.ts",
      privateVar: "/private/var/folders/aa/bb/T/run/log.txt",
      url: auditUrl,
    });
    expect(previewToolScalar(auditUrl, 500)).toBe(auditUrl);
  });

  test("redacts assignments and preserves punctuation-adjacent paths in scalar and structured text", () => {
    const hostile =
      'env OPENAI_API_KEY="sk-live-secret" Compared,/workspace/secret/file.ts; then;/app/worker-engine/private.ts';

    const scalar = previewToolScalar(hostile, 500);
    const preview = projectToolPayload({ command: hostile }, { toolName: "Bash", section: "input" });

    for (const text of [scalar, preview.text]) {
      expect(text).not.toContain("sk-live-secret");
      expect(text).toContain("Compared,/workspace/secret/file.ts");
      expect(text).toContain("then;/app/worker-engine/private.ts");
    }
    expect(preview.redacted).toBe(true);
  });

  test("applies deterministic depth, key, item, line, and character budgets", () => {
    const payload: Record<string, unknown> = {
      items: Array.from({ length: TOOL_PAYLOAD_MAX_ITEMS + 9 }, (_, index) => index),
      huge: "x".repeat(TOOL_PAYLOAD_MAX_CHARS * 3),
      lines: Array.from({ length: TOOL_PAYLOAD_MAX_LINES + 25 }, (_, index) => `line-${index}`).join("\n"),
    };
    for (let index = 0; index < TOOL_PAYLOAD_MAX_KEYS + 7; index += 1) payload[`key-${index}`] = index;
    payload.self = payload;

    const first = projectToolPayload(payload, { toolName: "unknown_tool", section: "result" });
    const second = projectToolPayload(payload, { toolName: "unknown_tool", section: "result" });

    expect(first).toEqual(second);
    expect(first.text.length).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_CHARS);
    expect(first.text.split("\n").length).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_LINES);
    expect(first.omitted.chars).toBeGreaterThan(0);
    expect(first.omitted.keys).toBeGreaterThan(0);
    expect(first.omitted.items).toBeGreaterThan(0);
    expect(first.text).toContain("keys omitted");
    expect(first.text).toContain("items omitted");
    expect(first.truncated).toBe(true);
  });

  test("stops a branching depth-6 payload at the global structural node budget", () => {
    let descriptorReads = 0;
    const branching = (depth: number): object => {
      const target: Record<string, unknown> = {};
      if (depth > 0) {
        for (let index = 0; index < 6; index += 1) target[`branch-${index}`] = branching(depth - 1);
      }
      return new Proxy(target, {
        getOwnPropertyDescriptor(inner, property) {
          descriptorReads += 1;
          return Reflect.getOwnPropertyDescriptor(inner, property);
        },
      });
    };

    const preview = projectToolPayload(branching(6), { toolName: "mystery", section: "result" });

    expect(preview.truncated).toBe(true);
    expect(preview.text.length).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_CHARS);
    expect(descriptorReads).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_PROJECTED_NODES * 7);
  });

  test("stops enumerable own-key descriptor work at a constant multiple of the key budget", () => {
    let descriptorReads = 0;
    const target = Object.fromEntries(Array.from({ length: 10_000 }, (_, index) => [`key-${index}`, index]));
    const payload = new Proxy(target, {
      getOwnPropertyDescriptor(inner, property) {
        descriptorReads += 1;
        return Reflect.getOwnPropertyDescriptor(inner, property);
      },
    });

    const preview = projectToolPayload(payload, { toolName: "mystery", section: "result" });

    expect(preview.truncated).toBe(true);
    expect(preview.omitted.keys).toBeGreaterThan(0);
    // Proxy enumeration and the explicit data-descriptor read can each touch a
    // key. Format inference adds a few fixed reads, but work stays proportional
    // to the 50-key projection budget rather than the hostile 10,000-key input.
    expect(descriptorReads).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_KEYS * 3);
  });

  test("bounds the materialized pretty-JSON projection before final omission text", () => {
    const payload: Record<string, unknown> = {};
    for (let index = 0; index < TOOL_PAYLOAD_MAX_KEYS; index += 1) {
      payload[`${"long-key-".repeat(12)}${index}`] = "value".repeat(300);
    }

    const preview = projectToolPayload(payload, { toolName: "mystery", section: "result" });
    const markerStart = preview.text.lastIndexOf("\n[… omitted:");
    const serializedProjection = markerStart >= 0 ? preview.text.slice(0, markerStart) : preview.text;

    expect(() => JSON.parse(serializedProjection)).not.toThrow();
    expect(serializedProjection.length).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_CHARS);
    expect(preview.text.length).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_CHARS);
  });

  test("derives two section limits from the named expanded-card budget", () => {
    const input = projectToolPayload("i".repeat(TOOL_PAYLOAD_MAX_CHARS * 2), {
      toolName: "mystery",
      section: "input",
    });
    const result = projectToolPayload("r".repeat(TOOL_PAYLOAD_MAX_CHARS * 2), {
      toolName: "mystery",
      section: "result",
    });

    expect(TOOL_PAYLOAD_MAX_CHARS * 2).toBe(TOOL_PAYLOAD_MAX_CARD_CHARS);
    expect(input.text.length + result.text.length).toBeLessThanOrEqual(TOOL_PAYLOAD_MAX_CARD_CHARS);
  });

  test("propagates truncation metadata from oversized keys", () => {
    const preview = projectToolPayload({ ["k".repeat(500)]: "value" }, { toolName: "Read", section: "result" });
    expect(preview.truncated).toBe(true);
    expect(preview.omitted.chars).toBeGreaterThan(0);
    expect(preview.text).toContain("chars omitted");
  });

  test("infers only allowlisted JSON, HTML, shell, and text formats", () => {
    expect(
      projectToolPayload({ command: "bun test" }, { toolName: "command_execution", section: "input" }).format,
    ).toBe("shell");
    expect(
      projectToolPayload({ html_code: "<main>Hello</main>" }, { toolName: "Write", section: "input" }).format,
    ).toBe("html");
    expect(projectToolPayload("<main>Hello</main>", { toolName: "readToolCall", section: "result" }).format).toBe(
      "html",
    );
    expect(projectToolPayload({ ok: true }, { toolName: "mystery", section: "result" }).format).toBe("json");
    expect(projectToolPayload("plain output", { toolName: "mystery", section: "result" }).format).toBe("text");
  });

  test("preserves hostile object keys without mutating the projected object prototype", () => {
    const payload = JSON.parse('{"__proto__":{"polluted":true},"safe":"ok"}') as Record<string, unknown>;

    const preview = projectToolPayload(payload, { toolName: "mystery", section: "result" });
    const parsed = JSON.parse(preview.text) as Record<string, unknown>;

    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });

  test("contains an object whose key enumeration throws", () => {
    const payload = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("hostile ownKeys");
        },
      },
    );

    const preview = projectToolPayload(payload, { toolName: "mystery", section: "result" });

    expect(preview.text).toContain("[Unreadable object]");
    expect(preview.truncated).toBe(true);
  });

  test("does not invoke data accessors during format inference or projection", () => {
    let getterCalls = 0;
    const payload = {};
    Object.defineProperty(payload, "anthropic_api_key", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "secret-from-getter";
      },
    });
    Object.defineProperty(payload, "command", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "echo unsafe";
      },
    });

    const preview = projectToolPayload(payload, { toolName: "Bash", section: "input" });

    expect(getterCalls).toBe(0);
    expect(preview.text).toContain("[REDACTED]");
    expect(preview.text).toContain("[Unreadable value]");
    expect(preview.text).not.toContain("secret-from-getter");
    expect(preview.text).not.toContain("echo unsafe");
  });

  test("contains descriptor traps during format inference and specialization", () => {
    const payload = new Proxy(
      {},
      {
        ownKeys() {
          return ["html_code"];
        },
        getOwnPropertyDescriptor() {
          throw new Error("hostile descriptor");
        },
      },
    );

    const preview = projectToolPayload(payload, { toolName: "Write", section: "input" });

    expect(preview.text).toContain("[Unreadable object]");
    expect(preview.truncated).toBe(true);
  });

  test("contains a revoked proxy before array detection or traversal", () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    const preview = projectToolPayload(revocable.proxy, { toolName: "mystery", section: "result" });

    expect(preview.text).toContain("[Unreadable value]");
    expect(preview.truncated).toBe(true);
  });
});
