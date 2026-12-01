// Not in the open-source edition. Private source: same path.
//
// Not in this edition: there is no Marketplace, so no talent brief waits to reach a talent. The Tasks list's
// Stuck lens reads this set next to its stuck sessions; here it is empty (the threshold is still referenced, so
// the statement that carries it as a parameter stays valid).
export const stuckBriefTaskIdsSql = (minutes: string): string =>
  `SELECT NULL::uuid WHERE ${minutes}::int IS NULL AND FALSE`;
