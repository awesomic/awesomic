import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  assertStoredChatSandboxIdentity,
  CHAT_SANDBOX_WORKSPACE_NAMESPACE_ENV,
  chatSandboxName,
  chatSandboxNamePrefix,
  taskIdFromChatSandboxName,
} from "../chat-sandbox-name.ts";

const TASK_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ORIGINAL_NAMESPACE = process.env.VERCEL_SANDBOX_WORKSPACE_NAMESPACE;

function setNamespace(namespace: string | undefined): void {
  if (namespace === undefined) {
    delete process.env.VERCEL_SANDBOX_WORKSPACE_NAMESPACE;
  } else {
    process.env.VERCEL_SANDBOX_WORKSPACE_NAMESPACE = namespace;
  }
}

beforeEach(() => setNamespace(undefined));
afterEach(() => setNamespace(ORIGINAL_NAMESPACE));

describe("Vercel chat sandbox workspace namespace", () => {
  test("missing namespace preserves the deployed legacy identity", () => {
    expect(CHAT_SANDBOX_WORKSPACE_NAMESPACE_ENV).toBe("VERCEL_SANDBOX_WORKSPACE_NAMESPACE");
    expect(chatSandboxNamePrefix()).toBe("chat-");
    expect(chatSandboxName(TASK_ID)).toBe(`chat-${TASK_ID}`);
    expect(taskIdFromChatSandboxName(`chat-${TASK_ID}`)).toBe(TASK_ID);
  });

  test("two namespaces produce distinct identities for the same task", () => {
    setNamespace("0123456789abcdef");
    const first = chatSandboxName(TASK_ID);

    setNamespace("fedcba9876543210");
    const second = chatSandboxName(TASK_ID);

    expect(first).toBe(`ws-0123456789abcdef-chat-${TASK_ID}`);
    expect(second).toBe(`ws-fedcba9876543210-chat-${TASK_ID}`);
    expect(first).not.toBe(second);
    expect(first.startsWith("chat-")).toBe(false);
    expect(second.startsWith("chat-")).toBe(false);
  });

  test("a namespaced parser rejects sibling and legacy inventory", () => {
    setNamespace("0123456789abcdef");
    expect(taskIdFromChatSandboxName(`ws-0123456789abcdef-chat-${TASK_ID}`)).toBe(TASK_ID);
    expect(taskIdFromChatSandboxName(`ws-fedcba9876543210-chat-${TASK_ID}`)).toBeNull();
    expect(taskIdFromChatSandboxName(`chat-${TASK_ID}`)).toBeNull();
  });

  test("the scoped prefix excludes sibling and legacy inventory", () => {
    setNamespace("0123456789abcdef");
    const prefix = chatSandboxNamePrefix();

    expect(prefix).toBe("ws-0123456789abcdef-chat-");
    expect(`ws-0123456789abcdef-chat-${TASK_ID}`.startsWith(prefix)).toBe(true);
    expect(`ws-fedcba9876543210-chat-${TASK_ID}`.startsWith(prefix)).toBe(false);
    expect(`chat-${TASK_ID}`.startsWith(prefix)).toBe(false);
  });

  test("invalid non-empty namespace fails closed", () => {
    for (const invalid of ["cambridge", "ABCDEF0123456789", "0123456789abcdef/", "short", " "]) {
      setNamespace(invalid);
      expect(() => chatSandboxNamePrefix()).toThrow("Invalid Vercel sandbox workspace namespace");
      expect(() => chatSandboxName(TASK_ID)).toThrow("Invalid Vercel sandbox workspace namespace");
      expect(() => taskIdFromChatSandboxName(`chat-${TASK_ID}`)).toThrow("Invalid Vercel sandbox workspace namespace");
    }
  });

  test("a stored sibling or legacy identity fails closed under a namespace", () => {
    setNamespace("0123456789abcdef");
    expect(() => assertStoredChatSandboxIdentity(TASK_ID, null)).not.toThrow();
    expect(() => assertStoredChatSandboxIdentity(TASK_ID, `ws-0123456789abcdef-chat-${TASK_ID}`)).not.toThrow();
    expect(() => assertStoredChatSandboxIdentity(TASK_ID, `ws-fedcba9876543210-chat-${TASK_ID}`)).toThrow(
      "Stored Vercel chat sandbox identity does not match",
    );
    expect(() => assertStoredChatSandboxIdentity(TASK_ID, `chat-${TASK_ID}`)).toThrow(
      "Stored Vercel chat sandbox identity does not match",
    );
  });
});
