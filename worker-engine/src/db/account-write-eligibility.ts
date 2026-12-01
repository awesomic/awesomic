type PgParameter = `$${number}` | `$${number}::uuid`;
export type AccountWriteLock = "share" | "update";

function assertPgParameter(parameter: string): asserts parameter is PgParameter {
  if (!/^\$[1-9][0-9]*(?:::[a-z][a-z0-9_]*)?$/.test(parameter)) {
    throw new Error("account write-eligibility SQL requires a positional PostgreSQL parameter");
  }
}

/**
 * The row lock serializes a user write with account-deletion admission. Once
 * admission disables the user, the write becomes ineligible in the same SQL
 * statement or transaction instead of reopening a check/use race.
 */
export function accountWriteEligibleUserSql(parameter: PgParameter, lock: AccountWriteLock): string {
  assertPgParameter(parameter);
  let lockSql: string;
  switch (lock) {
    case "share":
      lockSql = "FOR SHARE";
      break;
    case "update":
      lockSql = "FOR UPDATE";
      break;
    default:
      throw new Error("account write-eligibility SQL requires a share or update lock");
  }
  return `SELECT id FROM users WHERE id = ${parameter} AND disabled = FALSE ${lockSql}`;
}

/** Admin re-enable uses the operation row as its write-eligibility fence. */
export function activeAccountDeletionSql(parameter: PgParameter): string {
  assertPgParameter(parameter);
  return `SELECT 1 FROM account_deletion_operations
           WHERE user_id = ${parameter} AND state <> 'complete'
           LIMIT 1`;
}
