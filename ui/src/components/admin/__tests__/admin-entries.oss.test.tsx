// Public-only test (open-source edition): every Admin entry point renders nothing, even for role=admin.
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminCommandItem } from "../AdminCommandItem";
import { adminSidebarEntry } from "../admin-sidebar-entry";
import { ManageTrendsLink } from "../ManageTrendsLink";

describe("ee-admin entry stubs", () => {
  test("the command palette gets no Admin item", () => {
    expect(renderToStaticMarkup(<AdminCommandItem onSelect={() => {}} />)).toBe("");
  });

  test("the sidebar gets no Admin handler for an admin", () => {
    expect(adminSidebarEntry(true, () => {})).toEqual({});
  });

  test("the Trends page gets no Manage Trends link", () => {
    expect(renderToStaticMarkup(<ManageTrendsLink />)).toBe("");
  });
});
