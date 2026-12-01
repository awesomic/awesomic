/**
 * SQL text: the task row `alias` belongs to `userIdSql` — they created it, or a person assigned
 * it to them (`tasks.assigned_to`, migration 370). An assigned task is the assignee's as much as
 * its creator's, so every "is this the viewer's own chat" leg reads this one predicate.
 *
 * Both arguments are trusted SQL (a table alias and a column or `$n`), never user input. It is a
 * cross-column OR: use it where the rows are already bounded (one project, one task). A paged
 * list over every task reads the two sides as separate keyset branches instead
 * (`api/task-db.ts`, `ownedBy`).
 */
export function taskOwnedBySql(alias: string, userIdSql: string): string {
  return `(${alias}.created_by = ${userIdSql} OR ${alias}.assigned_to = ${userIdSql})`;
}
