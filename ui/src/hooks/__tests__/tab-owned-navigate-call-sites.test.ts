import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const UI_SRC = resolve(import.meta.dir, "../..");

/**
 * Creating a task spans an await, and the route that follows belongs to the tab
 * the user submitted from. `useTabOwnedNavigate` captures that tab before the
 * request; a bare `useNavigate` hands the router a path the tab layer can only
 * attribute to whichever tab is active when the response lands, which is how
 * switching tabs mid-request overwrote the wrong one.
 *
 * The hook's own tests prove it keeps that ownership. They cannot prove a call
 * site uses it, and the `Edit with AI` entry point on the project canvas did
 * not — it awaited `createTask` and then navigated bare, reproducing the exact
 * race the hook exists to remove.
 *
 * The list is derived from the source rather than written down here, so a new
 * entry point added later fails this test instead of silently reintroducing the
 * race.
 */
describe("navigation after createTask", () => {
  test("every call site that awaits createTask navigates through the owning tab", async () => {
    const sources = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: UI_SRC })].filter(
      (path) => !path.includes("__tests__"),
    );

    const awaitingCreateTask: string[] = [];
    const missingOwnedNavigate: string[] = [];
    for (const path of sources) {
      const contents = await readFile(resolve(UI_SRC, path), "utf8");
      if (!contents.includes("await createTask(")) continue;
      awaitingCreateTask.push(path);
      if (!contents.includes("use-tab-owned-navigate")) missingOwnedNavigate.push(path);
    }

    // A scan that matched nothing would pass vacuously.
    expect(awaitingCreateTask.length).toBeGreaterThan(0);
    expect(missingOwnedNavigate).toEqual([]);
  });
});
