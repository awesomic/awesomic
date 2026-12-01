import { describe, expect, test } from "bun:test";
import {
  AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE,
  AgentFilesystemConfinementUnavailableError,
  isMissingFilesystemConfinementHelperError,
  SOMIC_FS_CONFINEMENT_EXECUTABLE,
} from "@/runtime/agent-filesystem-policy.ts";

/**
 * The confinement helper is a Linux/Landlock binary built into the worker image by
 * worker-engine/Dockerfile, so a worker running outside that image can never confine
 * a turn. Its spawn then fails with ENOENT, and the Cursor adapter used to relabel
 * that as "Cursor host process failed to start" — a packaging fault wearing a
 * provider failure's message, which is what made issue #2380 unreadable.
 */
describe("isMissingFilesystemConfinementHelperError", () => {
  const spawnEnoent = (path: string) =>
    Object.assign(new Error(`ENOENT: no such file or directory, posix_spawn '${path}'`), {
      code: "ENOENT",
      errno: -2,
      syscall: "posix_spawn",
      path,
    });

  test("recognises the real Bun.spawn ENOENT for the confinement helper", () => {
    expect(isMissingFilesystemConfinementHelperError(spawnEnoent(SOMIC_FS_CONFINEMENT_EXECUTABLE))).toBe(true);
  });

  test("does not claim an ENOENT for a different binary — that is the agent's own failure", () => {
    expect(isMissingFilesystemConfinementHelperError(spawnEnoent("/usr/local/bin/cursor-agent"))).toBe(false);
  });

  test("does not claim a non-ENOENT failure of the helper", () => {
    const denied = Object.assign(new Error("EACCES"), { code: "EACCES", path: SOMIC_FS_CONFINEMENT_EXECUTABLE });
    expect(isMissingFilesystemConfinementHelperError(denied)).toBe(false);
  });

  test("is safe on non-error values", () => {
    for (const value of [null, undefined, "ENOENT", 42, {}]) {
      expect(isMissingFilesystemConfinementHelperError(value)).toBe(false);
    }
  });

  test("the named error carries the code, the helper path, and its cause", () => {
    const cause = spawnEnoent(SOMIC_FS_CONFINEMENT_EXECUTABLE);
    const error = new AgentFilesystemConfinementUnavailableError(
      `${AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE}: filesystem confinement helper is missing at ${SOMIC_FS_CONFINEMENT_EXECUTABLE}.`,
      { cause },
    );
    expect(error.code).toBe(AGENT_FILESYSTEM_CONFINEMENT_ERROR_CODE);
    expect(error.message).toContain(SOMIC_FS_CONFINEMENT_EXECUTABLE);
    expect(error.cause).toBe(cause);
  });
});
