import { describe, expect, test } from "bun:test";
import { callerPrivateRoots, withChildLocationNote } from "../child-location-note.ts";

const CALLER = "/vercel/sandbox/artifacts/projects/10a0c356-6ee1-40ca-813c-da393fd86804";
const COPY =
  "/vercel/sandbox/artifacts/.somic-agent-children/10a0c356-6ee1-40ca-813c-da393fd86804/6bb57172-b248-407d-a08e-1c8fd30b6114/6960d342-27bd-4342-90a4-bd2cdc1f862a/project";
const CALLER_TMP = "/vercel/sandbox/artifacts/.somic-agent-turns/6bb57172-b248-407d-a08e-1c8fd30b6114";
const CALLER_CONTEXT = "/vercel/sandbox/artifacts/.somic-chat-contexts/10a0c356-6ee1-40ca-813c-da393fd86804/main";

describe("withChildLocationNote", () => {
  test("an isolated child learns where the caller's folder is copied, so the caller's absolute paths map", () => {
    const prompt = `Review ${CALLER}/somic/.claude/worktrees/uiux-task-20261102`;
    const out = withChildLocationNote(prompt, { callerCwd: CALLER, childCwd: COPY, callerPrivateRoots: [] });

    expect(out.endsWith(`\n\n${prompt}`)).toBe(true);
    expect(out).toContain(`\`${CALLER}\``);
    expect(out).toContain(`\`${COPY}\``);
    expect(out).toContain(`for a path under \`${CALLER}\`, use the same path under \`${COPY}\``);
  });

  test("a child under a filesystem policy learns the caller's private folders are out of reach", () => {
    const prompt = `Read ${CALLER_TMP}/pz/notes.md`;
    const out = withChildLocationNote(prompt, {
      callerCwd: CALLER,
      childCwd: CALLER,
      callerPrivateRoots: [CALLER_TMP, CALLER_CONTEXT],
    });

    expect(out.endsWith(`\n\n${prompt}`)).toBe(true);
    expect(out).toContain(`\`${CALLER_TMP}\``);
    expect(out).toContain(`\`${CALLER_CONTEXT}\``);
    // A child in the caller's own folder is not told about a copy.
    expect(out).not.toContain("copied");
  });

  test("a child in the caller's own folder with no private roots gets its prompt unchanged", () => {
    expect(withChildLocationNote("review", { callerCwd: CALLER, childCwd: CALLER, callerPrivateRoots: [] })).toBe(
      "review",
    );
  });
});

describe("callerPrivateRoots", () => {
  const base = { version: 1 as const, runtimeReadExecuteRoots: ["/usr"], authReadRoots: [] };

  test("a project chat's turn temp and chat context; a task chat's turn temp; none without a policy", () => {
    expect(
      callerPrivateRoots({
        ...base,
        kind: "agent_project_and_context_v1",
        projectRoot: CALLER,
        contextRoot: CALLER_CONTEXT,
        temporaryRoot: CALLER_TMP,
      }),
    ).toEqual([CALLER_TMP, CALLER_CONTEXT]);
    expect(
      callerPrivateRoots({
        ...base,
        kind: "agent_task_v1",
        taskId: "6bb57172-b248-407d-a08e-1c8fd30b6114",
        taskRoot: "/vercel/sandbox/artifacts/6bb57172-b248-407d-a08e-1c8fd30b6114",
        temporaryRoot: CALLER_TMP,
      }),
    ).toEqual([CALLER_TMP]);
    expect(callerPrivateRoots(undefined)).toEqual([]);
  });
});
