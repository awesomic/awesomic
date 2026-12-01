// Not in the open-source edition. Private source: same path.
/** No admin area in this edition, so the sidebar never gets an "Admin" item. */
export function adminSidebarEntry(_isAdmin: boolean, _onOpenAdmin: () => void): { onOpenAdmin?: () => void } {
  return {};
}
