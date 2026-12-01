import { describe, expect, test } from "bun:test";
import { dirname, isAbsolute, relative } from "node:path";
import {
  CHAT_CONTEXT_STORE_DIRECTORY,
  resolveExternalChatContextPaths,
  resolveExternalChatContextRoot,
} from "../chat-context-paths.ts";

const PROJECT_ID = "10000000-0000-4000-8000-000000000001";
const PROJECT_ROOT = `/srv/artifacts/projects/${PROJECT_ID}`;

describe("external chat context paths", () => {
  test("derives the physical store from the durable project id and slug", () => {
    const projectStore = resolveExternalChatContextPaths(PROJECT_ROOT, PROJECT_ID, "launch-page").storeProjectRoot;
    const contextRoot = resolveExternalChatContextRoot(PROJECT_ROOT, PROJECT_ID, "launch-page");

    expect(CHAT_CONTEXT_STORE_DIRECTORY).toBe(".somic-chat-contexts");
    expect(projectStore).toBe(`/srv/artifacts/.somic-chat-contexts/${PROJECT_ID}`);
    expect(contextRoot).toBe(`/srv/artifacts/.somic-chat-contexts/${PROJECT_ID}/launch-page`);
    expect(dirname(projectStore)).toBe("/srv/artifacts/.somic-chat-contexts");
    expect(relative(PROJECT_ROOT, contextRoot).startsWith("..")).toBe(true);
    expect(isAbsolute(relative(PROJECT_ROOT, contextRoot))).toBe(false);
  });

  test("keeps the logical legacy spelling under the canonical project root", () => {
    expect(resolveExternalChatContextPaths(PROJECT_ROOT, PROJECT_ID, "launch-page").legacyContextRoot).toBe(
      `/srv/artifacts/projects/${PROJECT_ID}/.context/launch-page`,
    );
  });

  test("rejects mismatched project identities and unsafe slugs", () => {
    expect(() =>
      resolveExternalChatContextRoot(PROJECT_ROOT, "20000000-0000-4000-8000-000000000002", "launch-page"),
    ).toThrow(/project workspace identity/);
    expect(() => resolveExternalChatContextRoot(PROJECT_ROOT, PROJECT_ID, "../sibling")).toThrow(
      /invalid chat context slug/,
    );
  });

  test("rejects a project root outside the canonical projects directory", () => {
    expect(() =>
      resolveExternalChatContextRoot(`/srv/artifacts/not-projects/${PROJECT_ID}`, PROJECT_ID, "launch"),
    ).toThrow(/canonical project workspace/);
  });
});
