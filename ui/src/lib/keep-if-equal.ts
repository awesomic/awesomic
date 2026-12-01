/**
 * Equality over JSON-shaped data (what an API response parses into): primitives
 * by value, arrays by position, plain objects by own keys, all the way down.
 */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let index = 0; index < a.length; index += 1) if (!jsonEqual(a[index], b[index])) return false;
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) if (!Object.hasOwn(right, key) || !jsonEqual(left[key], right[key])) return false;
  return true;
}

/**
 * The previous value when a refetch brought back the same data, else the new
 * one. A background refresh that changed nothing then keeps every memo, selector
 * and memoized row downstream of it from re-rendering a whole page.
 */
export function keepIfEqual<T>(previous: T, next: T): T {
  return jsonEqual(previous, next) ? previous : next;
}
