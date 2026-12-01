/**
 * The agent's operations, validated and turned into a plan the host runs: CDP
 * calls the host makes itself, or agent-browser argv the host builds. Nothing
 * from the request reaches agent-browser except a validated ref, selector,
 * option label or wait condition — never a flag, and never a typed value:
 * argv is world-readable on the VM, so text is typed by the host over CDP.
 */
import { isAgentOpenableUrl, isBrowserAgentOp } from "@/shared/browser-contract.ts";
import { HostError } from "./errors.ts";
import { isDeniedAccelerator, parseKeyCombo } from "./input.ts";

/** Default and cap for `wait`. */
const DEFAULT_WAIT_S = 10;
const MAX_WAIT_S = 30;
const MAX_TYPED_TEXT = 10_000;
const MAX_ARG = 512;
const REF_RE = /^@?(e[0-9]{1,6})$/;
const WAIT_LOADS = ["load", "domcontentloaded", "networkidle"] as const;
const SCROLL_DIRECTIONS = ["up", "down", "left", "right"] as const;
const READ_WHATS = ["text", "url", "title"] as const;

export type AgentPlan =
  | { kind: "tabs" }
  | { kind: "open"; url: string }
  | { kind: "history"; action: "back" | "forward" | "reload" }
  | { kind: "screenshot" }
  | { kind: "close" }
  | { kind: "read_meta"; what: "url" | "title" }
  | { kind: "press"; key: string; code: string; modifiers: number }
  /** agent-browser runs `argv`; `redact` marks page text that must be redacted before it leaves. */
  | { kind: "cli"; argv: string[]; timeoutMs: number; redact: boolean }
  /** Focus (and for fill, clear) through agent-browser, then the host types `text` over CDP. */
  | { kind: "type"; argv: string[]; text: string };

function bad(message: string): HostError {
  return new HostError("browser_op_not_allowed", message);
}

function ref(args: Record<string, unknown>): string {
  const match = typeof args.ref === "string" ? REF_RE.exec(args.ref.trim()) : null;
  if (!match?.[1]) throw bad("`ref` must be an element ref from the last snapshot, like @e3.");
  return `@${match[1]}`;
}

/** A free-text argument that becomes one argv element: bounded and never flag-shaped. */
function plainArg(value: unknown, name: string, max = MAX_ARG): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw bad(`\`${name}\` must be a non-empty string of at most ${max} characters.`);
  }
  if (value.startsWith("-") || value.includes("\0")) throw bad(`\`${name}\` cannot start with "-".`);
  return value;
}

function typedText(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_TYPED_TEXT || value.includes("\0")) {
    throw bad(`\`value\` must be a string of at most ${MAX_TYPED_TEXT} characters.`);
  }
  return value;
}

const CLI_TIMEOUT_MS = 30_000;

export function planAgentOp(op: unknown, args: Record<string, unknown>): AgentPlan {
  if (!isBrowserAgentOp(op)) throw bad("Unknown browser operation.");
  switch (op) {
    case "tabs":
      return { kind: "tabs" };
    case "open": {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!isAgentOpenableUrl(url)) {
        throw new HostError("browser_url_not_allowed", "Only http(s) pages and about:blank can be opened.");
      }
      return { kind: "open", url };
    }
    case "back":
    case "forward":
    case "reload":
      return { kind: "history", action: op };
    case "screenshot":
      return { kind: "screenshot" };
    case "close":
      return { kind: "close" };
    case "snapshot": {
      const argv = ["snapshot", "-i", "-c"];
      if (args.selector !== undefined) argv.push("-s", plainArg(args.selector, "selector"));
      return { kind: "cli", argv, timeoutMs: CLI_TIMEOUT_MS, redact: true };
    }
    case "click":
    case "hover":
      return { kind: "cli", argv: [op, ref(args)], timeoutMs: CLI_TIMEOUT_MS, redact: false };
    case "fill":
      return { kind: "type", argv: ["fill", ref(args), ""], text: typedText(args.value) };
    case "type":
      return { kind: "type", argv: ["focus", ref(args)], text: typedText(args.value) };
    case "select":
      return {
        kind: "cli",
        argv: ["select", ref(args), plainArg(args.value, "value")],
        timeoutMs: CLI_TIMEOUT_MS,
        redact: false,
      };
    case "scroll": {
      if (args.ref !== undefined) {
        return { kind: "cli", argv: ["scrollintoview", ref(args)], timeoutMs: CLI_TIMEOUT_MS, redact: false };
      }
      const direction = args.direction ?? "down";
      if (!(SCROLL_DIRECTIONS as readonly unknown[]).includes(direction)) {
        throw bad("`direction` must be up, down, left or right.");
      }
      const amount = args.amount === undefined ? 600 : args.amount;
      if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || amount > 10_000) {
        throw bad("`amount` must be a whole number of pixels between 1 and 10000.");
      }
      return {
        kind: "cli",
        argv: ["scroll", String(direction), String(amount)],
        timeoutMs: CLI_TIMEOUT_MS,
        redact: false,
      };
    }
    case "press": {
      const combo = typeof args.key === "string" ? parseKeyCombo(args.key.trim()) : null;
      if (!combo) throw bad("`key` must be a key like Enter, Tab, ArrowDown, a, or Control+a.");
      if (isDeniedAccelerator(combo.key, combo.code, combo.modifiers)) {
        throw bad("That key opens browser windows or tools and is not allowed.");
      }
      return { kind: "press", ...combo };
    }
    case "wait": {
      const seconds = args.timeout_s === undefined ? DEFAULT_WAIT_S : args.timeout_s;
      if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_WAIT_S) {
        throw bad(`\`timeout_s\` must be between 0 and ${MAX_WAIT_S}.`);
      }
      const conditions = [args.text, args.url, args.load].filter((value) => value !== undefined);
      if (conditions.length !== 1) throw bad("`wait` takes exactly one of `text`, `url` or `load`.");
      let argv: string[];
      if (args.text !== undefined) argv = ["wait", "--text", plainArg(args.text, "text")];
      else if (args.url !== undefined) argv = ["wait", "--url", plainArg(args.url, "url")];
      else {
        if (!(WAIT_LOADS as readonly unknown[]).includes(args.load)) {
          throw bad("`load` must be load, domcontentloaded or networkidle.");
        }
        argv = ["wait", "--load", String(args.load)];
      }
      return { kind: "cli", argv, timeoutMs: Math.ceil(seconds * 1_000), redact: false };
    }
    case "read": {
      const what = args.what ?? "text";
      if (!(READ_WHATS as readonly unknown[]).includes(what)) throw bad("`what` must be text, url or title.");
      if (what === "url" || what === "title") return { kind: "read_meta", what };
      const argv = args.ref === undefined ? ["read"] : ["get", "text", ref(args)];
      return { kind: "cli", argv, timeoutMs: CLI_TIMEOUT_MS, redact: true };
    }
  }
}

/** Maps an agent-browser failure message to the typed code the agent's skill keys off. */
export function cliErrorCode(
  message: string,
): "browser_stale_ref" | "browser_timeout" | "browser_tab_not_found" | "browser_action_failed" {
  if (
    /unknown ref|stale|no longer (?:attached|in the document)|detached|not found in (?:the )?snapshot/i.test(message)
  ) {
    return "browser_stale_ref";
  }
  if (/tab_gone|tab (?:is )?gone|no such target|target closed/i.test(message)) return "browser_tab_not_found";
  if (/time(?:d)? ?out/i.test(message)) return "browser_timeout";
  return "browser_action_failed";
}
