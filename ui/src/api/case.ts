/**
 * snake_case ↔ camelCase conversion at the API boundary.
 *
 * Invariant (AGENTS.md § Non-negotiable implementation rules.6 + §4 #21): wire format is snake_case on the server,
 * camelCase inside the UI (props / stores / component state). Conversion happens
 * exactly once, here, wired through `api/client.ts` `request()`. Never in a
 * component or store reducer.
 *
 * Guarantees:
 *  - Recursive over plain objects and arrays.
 *  - Passes Date / File / Blob / FormData / Map / Set / ArrayBuffer / TypedArray
 *    through unchanged (they are not JSON payloads).
 *  - Preserves key order (we build via `for…in` over own enumerable keys).
 *  - Idempotent on already-camel / already-snake strings — `"run_id"` → `"runId"`,
 *    `"runId"` → `"run_id"`; but round-tripping `"runId"` through `snakeToCamel`
 *    is a no-op, and `"run_id"` through `camelToSnake` is a no-op, so it is safe
 *    to apply twice (edge cases: acronyms, trailing digits — documented in tests).
 */

type Plain = Record<string, unknown>;

function isPlainObject(value: unknown): value is Plain {
  if (value === null || typeof value !== "object") return false;
  // Only convert "plain" objects — never built-in container types that carry
  // binary or temporal semantics. Their prototype is NOT Object.prototype.
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function snakeToCamelKey(key: string): string {
  // Match `_x` where x is a lowercase letter OR digit; convert `_x` → `X`.
  // Leading underscores are preserved (e.g. `_upstream` stays `_upstream`).
  if (!key.includes("_")) return key;
  return key.replace(/([^_])_([a-z0-9])/g, (_, a: string, b: string) => `${a}${b.toUpperCase()}`);
}

function camelToSnakeKey(key: string): string {
  // Insert `_` before each uppercase letter, then lowercase the whole thing.
  // Leading uppercase is kept as-is (then lowercased).
  if (!/[A-Z]/.test(key)) return key;
  return key.replace(/([a-z0-9])([A-Z])/g, (_, a: string, b: string) => `${a}_${b}`).toLowerCase();
}

function convert<T>(value: unknown, keyFn: (k: string) => string): T {
  if (Array.isArray(value)) {
    return value.map((item) => convert(item, keyFn)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Plain = {};
    for (const k of Object.keys(value)) {
      out[keyFn(k)] = convert(value[k], keyFn);
    }
    return out as T;
  }
  return value as T;
}

export function snakeToCamel<T = unknown>(value: unknown): T {
  return convert<T>(value, snakeToCamelKey);
}

export function camelToSnake<T = unknown>(value: unknown): T {
  return convert<T>(value, camelToSnakeKey);
}
