// Not in the open-source edition. Private source: same path.
//
// A group's Codex route is an Awesomic Cloud setting: in this edition every group is on the standard route.
export const CODEX_ROUTES = ["standard"] as const;
export type CodexRoute = (typeof CODEX_ROUTES)[number];
