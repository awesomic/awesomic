/**
 * The app_runtime capability must declare an unsupported runtime in its tool
 * DESCRIPTIONS, not only in its tool results.
 *
 * Production evidence (2026-08-06, 7-day window): `App runtime start/stop is
 * not available inside this isolated sandbox` was returned 17 times across 12
 * distinct sessions. Every one was a wasted turn — the runtime cannot serve
 * app_runtime, but the shim stays loaded deliberately so the agent cannot
 * quietly Bash-start a hidden dev server the App panel would never see. With
 * the descriptions written as if the tool works, the only way for the agent to
 * discover the limit was to call and fail.
 *
 * The behaviour under test is the declaration, not the error: the capability is
 * still advertised and the runtime error is unchanged.
 */

import { describe, expect, test } from "bun:test";
import { APP_RUNTIME_UNAVAILABLE_DESCRIPTION_PREFIX, describeAppRuntimeTool } from "../mcp-app-runtime-client.ts";

const ORIGINAL = "Start the configured app dev server through the App panel lifecycle.";

describe("describeAppRuntimeTool", () => {
  test("a supported runtime leaves the description exactly as written", () => {
    expect(describeAppRuntimeTool(ORIGINAL, {})).toBe(ORIGINAL);
  });

  test("a blank reason is treated as supported, never as a half-declared limit", () => {
    for (const blank of ["", "   "]) {
      expect(describeAppRuntimeTool(ORIGINAL, { APP_RUNTIME_UNSUPPORTED_REASON: blank })).toBe(ORIGINAL);
    }
  });

  test("an unsupported runtime states the limit before the original purpose", () => {
    const described = describeAppRuntimeTool(ORIGINAL, {
      APP_RUNTIME_UNSUPPORTED_REASON: "App runtime start/stop is not available inside this isolated sandbox.",
    });

    // Leads with the limit: a truncated description must still carry it.
    expect(described).toStartWith(APP_RUNTIME_UNAVAILABLE_DESCRIPTION_PREFIX);
    expect(described).toContain("not available inside this isolated sandbox");
    // The original purpose is retained, so the agent can still reason about
    // what it would have done and explain the limit to the user.
    expect(described).toContain(ORIGINAL);
  });

  test("the operator's own reason text is carried through verbatim", () => {
    const reason = "Attach a persistent Server in the App panel first.";
    expect(describeAppRuntimeTool(ORIGINAL, { APP_RUNTIME_UNSUPPORTED_REASON: reason })).toContain(reason);
  });
});

/**
 * End-to-end over the real MCP stdio wire. The unit tests above prove the
 * helper; this proves the helper is actually WIRED to every registered tool —
 * a description that is correct in isolation but never applied would leave the
 * production behaviour exactly as it was.
 *
 * Both entrypoints serve the same tool surface: the standalone bundle shipped to
 * DigitalOcean runtimes and Vercel Sandboxes, and the Studio host's in-process
 * server. Each is checked, so neither can drift from the other.
 */
const APP_RUNTIME_ENTRYPOINTS = [
  ["standalone bundle", "../mcp-app-runtime-client.ts"],
  ["Studio host", "../mcp-app-runtime.ts"],
] as const;

describe.each(APP_RUNTIME_ENTRYPOINTS)("app_runtime MCP server tool listing (%s)", (_label, entry) => {
  async function listTools(env: Record<string, string>): Promise<Array<{ name: string; description: string }>> {
    const child = Bun.spawn([process.execPath, "run", new URL(entry, import.meta.url).pathname], {
      env: { PATH: process.env.PATH ?? "", ...env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const send = (msg: unknown) => child.stdin.write(`${JSON.stringify(msg)}\n`);
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "somic-test", version: "1.0.0" },
        },
      });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      await child.stdin.flush();

      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (!line) continue;
          let msg: { id?: number; result?: { tools?: Array<{ name: string; description: string }> } };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.id === 2 && msg.result?.tools) return msg.result.tools;
        }
      }
      throw new Error("timed out waiting for tools/list");
    } finally {
      child.kill();
    }
  }

  test("every tool declares the limit when the runtime cannot serve app_runtime", async () => {
    const reason = "App runtime start/stop is not available inside this isolated sandbox.";
    const tools = await listTools({ APP_RUNTIME_UNSUPPORTED_REASON: reason });

    expect(tools.length).toBeGreaterThanOrEqual(6);
    // Named so a regression reports WHICH tool silently lost its declaration.
    const undeclared = tools
      .filter((t) => !t.description.startsWith(APP_RUNTIME_UNAVAILABLE_DESCRIPTION_PREFIX))
      .map((t) => t.name);
    expect(undeclared).toEqual([]);
  }, 45_000);

  test("a supported runtime advertises the tools with their original descriptions", async () => {
    const tools = await listTools({});

    expect(tools.length).toBeGreaterThanOrEqual(6);
    // The declaration must be conditional. Prefixing every runtime would tell
    // agents on a working DigitalOcean droplet that the tool is unavailable.
    const wronglyDeclared = tools
      .filter((t) => t.description.startsWith(APP_RUNTIME_UNAVAILABLE_DESCRIPTION_PREFIX))
      .map((t) => t.name);
    expect(wronglyDeclared).toEqual([]);
  }, 45_000);
});
