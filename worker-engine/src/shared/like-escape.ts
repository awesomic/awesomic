/**
 * Makes text match itself inside a SQL `LIKE`/`ILIKE` pattern: the pattern
 * characters `%` and `_` and the escape character `\` are each escaped with `\`.
 * Pair it with an explicit `ESCAPE '\'` in the statement, and bind the result as
 * a parameter; never splice it into SQL text.
 *
 *   `name ILIKE $1 ESCAPE '\'` with `%${escapeLikePattern(q)}%`
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}
