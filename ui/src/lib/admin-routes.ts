// Not in the open-source edition. Private source: same path.
// No Awesomic staff console in this edition: the route constants stay so the router still mounts
// them (each page renders nothing), and no section is ever active.
export const ADMIN_USER_USAGE_ROUTE = "/admin/usage/user/:userId";

export const ADMIN_USERS_PATH = "/admin/users";

export const ADMIN_USER_PROFILE_ROUTE = `${ADMIN_USERS_PATH}/:userId`;

export const ADMIN_TEAM_PROFILE_ROUTE = "/admin/teams/:teamId";

export const ADMIN_OPERATIONS_PROJECT_ROUTE = "/admin/operations/projects/:projectId";

export const ADMIN_OPERATIONS_TASK_ROUTE = "/admin/operations/tasks/:taskId";

export function activeAdminSectionPath(_pathname: string, _sectionPaths: readonly string[]): string | undefined {
  return undefined;
}
