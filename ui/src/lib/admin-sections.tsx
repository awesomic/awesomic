// Not in the open-source edition. Private source: same path.
import type { ComponentType } from "react";

export type AdminGroupId = string;

/** No Awesomic staff console in this edition: no admin groups or sections to list or route. */
export const ADMIN_GROUPS: readonly { readonly id: string; readonly label: string }[] = [];

export const ADMIN_SECTIONS: readonly {
  path: string;
  label: string;
  group: string;
  Component: ComponentType;
  Badge?: ComponentType;
}[] = [];

export const ADMIN_DEFAULT_PATH = "/admin";
