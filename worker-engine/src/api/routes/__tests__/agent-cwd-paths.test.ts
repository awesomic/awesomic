import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realPathInside, sanitizeRel } from "../agent-cwd-paths";

describe("agent cwd path helpers", () => {
  test("preserves the established relative-path normalization contract", () => {
    expect(sanitizeRel("/workspace", "pages/../index.html")).toBe("index.html");
    expect(() => sanitizeRel("/workspace", "")).toThrow("path must be a non-empty relative path");
    expect(() => sanitizeRel("/workspace", "/etc/passwd")).toThrow("path must be a non-empty relative path");
    expect(() => sanitizeRel("/workspace", "../secret.txt")).toThrow("path must not escape cwd");
  });

  test("accepts inside-cwd files and rejects an escaping symlink", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-cwd-paths-"));
    const outside = await mkdtemp(join(tmpdir(), "agent-cwd-outside-"));
    await mkdir(join(root, "nested"));
    await writeFile(join(root, "nested", "inside.txt"), "inside");
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(root, "outside-link"));

    expect(await realPathInside(root, join(root, "nested", "inside.txt"))).toBe(
      await realpath(join(root, "nested", "inside.txt")),
    );
    await expect(realPathInside(root, join(root, "outside-link"))).rejects.toThrow("path must not escape cwd");
  });
});
