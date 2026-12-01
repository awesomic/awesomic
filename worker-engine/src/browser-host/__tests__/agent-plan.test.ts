import { describe, expect, test } from "bun:test";
import { BROWSER_AGENT_OPS } from "@/shared/browser-contract.ts";
import { cliErrorCode, planAgentOp } from "../agent-plan.ts";
import { HostError } from "../errors.ts";

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof HostError ? error.code : "other";
  }
}

describe("agent op plans", () => {
  test("unknown ops are refused", () => {
    expect(code(() => planAgentOp("eval", {}))).toBe("browser_op_not_allowed");
    expect(code(() => planAgentOp("cookies", {}))).toBe("browser_op_not_allowed");
    expect(code(() => planAgentOp(undefined, {}))).toBe("browser_op_not_allowed");
  });

  test("every contract op has a plan", () => {
    const args: Record<string, Record<string, unknown>> = {
      open: { url: "https://example.com" },
      click: { ref: "@e1" },
      fill: { ref: "e1", value: "x" },
      type: { ref: "@e1", value: "x" },
      select: { ref: "@e1", value: "Two" },
      hover: { ref: "@e1" },
      press: { key: "Enter" },
      wait: { load: "load" },
    };
    for (const op of BROWSER_AGENT_OPS) expect(planAgentOp(op, args[op] ?? {}).kind).toBeTruthy();
  });

  test("open allows only http(s) and about:blank", () => {
    expect(planAgentOp("open", { url: "https://example.com/a" })).toEqual({
      kind: "open",
      url: "https://example.com/a",
    });
    expect(planAgentOp("open", { url: "about:blank" })).toEqual({ kind: "open", url: "about:blank" });
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,x",
      "file:///etc/passwd",
      "chrome://settings",
      "https://u:p@x.com",
    ]) {
      expect(code(() => planAgentOp("open", { url }))).toBe("browser_url_not_allowed");
    }
  });

  test("snapshot is always interactive + compact; selectors cannot be flags", () => {
    expect(planAgentOp("snapshot", {})).toEqual({
      kind: "cli",
      argv: ["snapshot", "-i", "-c"],
      timeoutMs: 30_000,
      redact: true,
    });
    expect(planAgentOp("snapshot", { selector: "#main" })).toMatchObject({
      argv: ["snapshot", "-i", "-c", "-s", "#main"],
    });
    expect(code(() => planAgentOp("snapshot", { selector: "--cdp=ws://evil" }))).toBe("browser_op_not_allowed");
  });

  test("refs are validated and normalized", () => {
    expect(planAgentOp("click", { ref: "e12" })).toMatchObject({ argv: ["click", "@e12"] });
    expect(code(() => planAgentOp("click", { ref: "#button" }))).toBe("browser_op_not_allowed");
    expect(code(() => planAgentOp("click", { ref: "@e1 --x" }))).toBe("browser_op_not_allowed");
  });

  test("typed text never reaches argv", () => {
    const fill = planAgentOp("fill", { ref: "@e3", value: "--secret value" });
    expect(fill).toEqual({ kind: "type", argv: ["fill", "@e3", ""], text: "--secret value" });
    const type = planAgentOp("type", { ref: "@e3", value: "hunter2" });
    expect(type).toEqual({ kind: "type", argv: ["focus", "@e3"], text: "hunter2" });
    expect(JSON.stringify((type as { argv: string[] }).argv)).not.toContain("hunter2");
  });

  test("press uses the key parser and the accelerator denylist", () => {
    expect(planAgentOp("press", { key: "Control+a" })).toEqual({ kind: "press", key: "a", code: "KeyA", modifiers: 2 });
    for (const key of ["F12", "Control+Shift+I", "Meta+t", "Control+w", "Control+n", "Control+Shift+n", "Control+o"]) {
      expect(code(() => planAgentOp("press", { key }))).toBe("browser_op_not_allowed");
    }
    expect(code(() => planAgentOp("press", { key: "Hyper+x" }))).toBe("browser_op_not_allowed");
  });

  test("wait takes exactly one condition and at most 30 s", () => {
    expect(planAgentOp("wait", { text: "Welcome", timeout_s: 5 })).toEqual({
      kind: "cli",
      argv: ["wait", "--text", "Welcome"],
      timeoutMs: 5_000,
      redact: false,
    });
    expect(code(() => planAgentOp("wait", { text: "a", url: "b" }))).toBe("browser_op_not_allowed");
    expect(code(() => planAgentOp("wait", { load: "load", timeout_s: 31 }))).toBe("browser_op_not_allowed");
    expect(code(() => planAgentOp("wait", { load: "idle" }))).toBe("browser_op_not_allowed");
  });

  test("scroll and read shapes", () => {
    expect(planAgentOp("scroll", {})).toMatchObject({ argv: ["scroll", "down", "600"] });
    expect(planAgentOp("scroll", { ref: "@e2" })).toMatchObject({ argv: ["scrollintoview", "@e2"] });
    expect(code(() => planAgentOp("scroll", { direction: "sideways" }))).toBe("browser_op_not_allowed");
    expect(planAgentOp("read", {})).toMatchObject({ kind: "cli", argv: ["read"], redact: true });
    expect(planAgentOp("read", { what: "text", ref: "@e4" })).toMatchObject({
      argv: ["get", "text", "@e4"],
      redact: true,
    });
    expect(planAgentOp("read", { what: "title" })).toEqual({ kind: "read_meta", what: "title" });
  });

  test("agent-browser failures map to typed codes", () => {
    expect(cliErrorCode("Unknown ref: e4")).toBe("browser_stale_ref");
    expect(cliErrorCode("Element is no longer attached to the DOM")).toBe("browser_stale_ref");
    expect(cliErrorCode("Timed out after 30000ms waiting for text")).toBe("browser_timeout");
    expect(cliErrorCode("tab_gone: bound tab closed")).toBe("browser_tab_not_found");
    expect(cliErrorCode("Element is covered by <div class=consent>")).toBe("browser_action_failed");
  });
});
