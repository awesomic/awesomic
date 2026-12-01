import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { compileWorkspaceIgnoreEntries, NO_WORKSPACE_IGNORE_RULES } from "../../agent/workspace-ignore-rules.ts";
import {
  buildWorkspaceOverwriteNotice,
  buildWorkspaceRecoveredKeptNotice,
  buildWorkspaceRecoveredUnverifiedNotice,
  buildWorkspaceStaleBaseConflictNotice,
} from "../../agent/workspace-pull-truncation-notice.ts";
import { WORKSPACE_PUSH_DIGEST_ALGORITHM } from "../file-bridge.ts";
import { WorkspaceStaleBaseGuard, WorkspaceStaleBaseOverwriteError } from "../workspace-stale-base-guard.ts";

function digestOf(text: string): string {
  return createHash("sha256").update(Buffer.from(text)).digest("hex");
}

describe("WorkspaceStaleBaseGuard digest algorithm", () => {
  test("hashes with the same algorithm the push digests were produced with", () => {
    // The guard hashes locally rather than importing
    // `WORKSPACE_PUSH_DIGEST_ALGORITHM` from `file-bridge.ts`, which imports the
    // guard — a symbol import would close a cycle. This pins the two together
    // so a change to the push algorithm cannot silently make every comparison
    // report a conflict.
    expect(WORKSPACE_PUSH_DIGEST_ALGORITHM).toBe("sha256");
    const content = Buffer.from("v1");
    const pushDigest = createHash(WORKSPACE_PUSH_DIGEST_ALGORITHM).update(content).digest("hex");
    expect(
      new WorkspaceStaleBaseGuard(new Map([["p", pushDigest]]), true, NO_WORKSPACE_IGNORE_RULES).conflicts(
        "p",
        content,
      ),
    ).toBe(false);
  });
});

describe("WorkspaceStaleBaseGuard", () => {
  /** One guard per case: the position rule is per-pull, per-path. */
  const judge = (
    pushDigest: string | undefined,
    priorContent: Buffer | undefined,
    baselineEnumeratedEveryPath = false,
  ): boolean =>
    new WorkspaceStaleBaseGuard(
      pushDigest === undefined ? new Map() : new Map([["p", pushDigest]]),
      baselineEnumeratedEveryPath,
      NO_WORKSPACE_IGNORE_RULES,
    ).conflicts("p", priorContent);

  test("allows the write when the host still holds exactly what this turn pushed", () => {
    expect(judge(digestOf("v1"), Buffer.from("v1"))).toBe(false);
  });

  test("reports a change a sibling chat made after the push, so the pull can name it", () => {
    expect(judge(digestOf("v1"), Buffer.from("v2 written by the other chat"))).toBe(true);
  });

  test("stops reporting a path once this pull's own save over it lands", () => {
    // The later save wins: after the pull writes over the sibling's bytes, its
    // own bytes are the expected host state, so a later-round resend is not a
    // second overwrite.
    const guard = new WorkspaceStaleBaseGuard(new Map([["p", digestOf("v1")]]), true, NO_WORKSPACE_IGNORE_RULES);
    expect(guard.conflicts("p", Buffer.from("v2 written by the other chat"))).toBe(true);
    guard.recordSuccessfulWrite("p", Buffer.from("agent v3"));
    expect(guard.conflicts("p", Buffer.from("agent v3"))).toBe(false);
  });

  test("advances the expected digest only after a successful write is recorded", () => {
    const guard = new WorkspaceStaleBaseGuard(new Map([["p", digestOf("v1")]]), true, NO_WORKSPACE_IGNORE_RULES);
    expect(guard.conflicts("p", Buffer.from("v1"))).toBe(false);
    // A failed write leaves the host and expected state on v1.
    expect(guard.conflicts("p", Buffer.from("v1"))).toBe(false);

    guard.recordSuccessfulWrite("p", Buffer.from("agent v2"));
    expect(guard.conflicts("p", Buffer.from("agent v2"))).toBe(false);
    expect(guard.conflicts("p", Buffer.from("sibling v3"))).toBe(true);
  });

  test("allows a file this turn created — no baseline means nothing to be stale against", () => {
    expect(judge(undefined, Buffer.from("brand new"))).toBe(false);
  });

  test("reports a file a sibling created after a complete push enumerated the tree", () => {
    // The path carries no push digest because it did not exist when we pushed.
    // Under a complete baseline that absence is evidence, not ignorance: the
    // host copy standing there now is a sibling's brand new file, and writing
    // over it loses the whole file rather than a single edit.
    expect(judge(undefined, Buffer.from("sibling's new file"), true)).toBe(true);
  });

  test("still creates the file when a complete baseline shows nothing on the host", () => {
    expect(judge(undefined, undefined, true)).toBe(false);
  });

  test("stays out of the way when the push baseline never enumerated every path", () => {
    // Absence from a partial baseline proves nothing, so refusing here would
    // strand ordinary turns that legitimately write files it never listed.
    expect(judge(undefined, Buffer.from("unknown provenance"), false)).toBe(false);
  });

  test("reports a push-time file a sibling chat deleted", () => {
    expect(judge(digestOf("v1"), undefined)).toBe(true);
  });

  test("compares content, not length — an equal-length edit is still a conflict", () => {
    expect(judge(digestOf("aaaa"), Buffer.from("bbbb"))).toBe(true);
  });

  test("treats byte-identical content as unchanged regardless of buffer identity", () => {
    const pushed = "shared line\nsecond line\n";
    expect(judge(digestOf(pushed), Buffer.from(pushed))).toBe(false);
  });
});

describe("WorkspaceStaleBaseGuard.unchangedSincePush", () => {
  test("recognises a re-sent pushed copy even after a sibling edit was reported", () => {
    const guard = new WorkspaceStaleBaseGuard(new Map([["p", digestOf("v1")]]), true, NO_WORKSPACE_IGNORE_RULES);
    expect(guard.conflicts("p", Buffer.from("v2 written by the other chat"))).toBe(true);
    expect(guard.unchangedSincePush("p", Buffer.from("v1"))).toBe(true);
  });

  test("does not excuse an agent edit or a path the push never held", () => {
    const guard = new WorkspaceStaleBaseGuard(new Map([["p", digestOf("v1")]]), true, NO_WORKSPACE_IGNORE_RULES);
    expect(guard.unchangedSincePush("p", Buffer.from("agent edit"))).toBe(false);
    expect(guard.unchangedSincePush("new", Buffer.from("v1"))).toBe(false);
  });

  test("keeps answering to the push digest after this pull wrote the path", () => {
    const guard = new WorkspaceStaleBaseGuard(new Map([["p", digestOf("v1")]]), true, NO_WORKSPACE_IGNORE_RULES);
    guard.recordSuccessfulWrite("p", Buffer.from("agent edit"));
    expect(guard.unchangedSincePush("p", Buffer.from("agent edit"))).toBe(false);
  });
});

describe("WorkspaceStaleBaseGuard and the push's ignore rules", () => {
  // The push enumerated `generated/` out on purpose, so a complete selection
  // still never looked there: a host copy under it is not a sibling's new file.
  const pushIgnore = compileWorkspaceIgnoreEntries(["generated"], []).rules;
  const eexist = Object.assign(new Error("create directory-bound file failed with errno 17"), { code: "EEXIST" });

  test("lets the sandbox copy home over a host file the push ignored", () => {
    const guard = new WorkspaceStaleBaseGuard(new Map(), true, pushIgnore);
    expect(guard.conflicts("generated/old.txt", Buffer.from("on the host from before"))).toBe(false);
    expect(guard.conflictsAfterWriteFailure("generated/old.txt", eexist, false)).toBe(false);
  });

  test("still reports a sibling's new file on a path the push did enumerate", () => {
    const guard = new WorkspaceStaleBaseGuard(new Map(), true, pushIgnore);
    expect(guard.conflicts("src/new.ts", Buffer.from("a sibling created this"))).toBe(true);
    expect(guard.conflictsAfterWriteFailure("src/other.ts", eexist, false)).toBe(true);
  });
});

describe("WorkspaceStaleBaseGuard.conflictsAfterWriteFailure", () => {
  const eexist = Object.assign(new Error("create directory-bound file failed with errno 17"), { code: "EEXIST" });
  const guard = (baselineEnumeratedEveryPath: boolean) =>
    new WorkspaceStaleBaseGuard(new Map(), baselineEnumeratedEveryPath, NO_WORKSPACE_IGNORE_RULES);

  test("reads EEXIST on a path with no prior host copy as a sibling create", () => {
    // The pull saw nothing at this path, so it used the exclusive create; the
    // kernel says a file is already there, which only a sibling can have made.
    expect(guard(true).conflictsAfterWriteFailure("p", eexist, false)).toBe(true);
  });

  test("leaves EEXIST on a path the pull already held as a real error", () => {
    // That path is written through the identity-bound replace, never the
    // exclusive create, so EEXIST there is a different fault.
    expect(guard(true).conflictsAfterWriteFailure("p", eexist, true)).toBe(false);
  });

  test("stays out of the way when the push baseline never enumerated every path", () => {
    // Same reason `conflicts` requires a complete enumeration: without one the
    // host copy cannot be attributed to a sibling, so the failed write is
    // reported as it always was.
    expect(guard(false).conflictsAfterWriteFailure("p", eexist, false)).toBe(false);
  });

  test("leaves every other write failure a transport fault", () => {
    const g = guard(true);
    expect(g.conflictsAfterWriteFailure("p", Object.assign(new Error("denied"), { code: "EACCES" }), false)).toBe(
      false,
    );
    expect(
      g.conflictsAfterWriteFailure("p", new Error("workspace pull destination is not a trusted regular file"), false),
    ).toBe(false);
    expect(g.conflictsAfterWriteFailure("p", null, false)).toBe(false);
    expect(g.conflictsAfterWriteFailure("p", undefined, false)).toBe(false);
  });
});

describe("WorkspaceStaleBaseOverwriteError", () => {
  test("names the refused path so the conflict can be reported per file", () => {
    const error = new WorkspaceStaleBaseOverwriteError("src/index.html");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("WorkspaceStaleBaseOverwriteError");
    expect(error.path).toBe("src/index.html");
    expect(error.message).toContain("src/index.html");
  });
});

describe("buildWorkspaceStaleBaseConflictNotice", () => {
  test("says nothing when no write was refused", () => {
    expect(buildWorkspaceStaleBaseConflictNotice(undefined)).toBeNull();
    expect(buildWorkspaceStaleBaseConflictNotice([])).toBeNull();
  });

  test("names the file and explains whose version survived", () => {
    const notice = buildWorkspaceStaleBaseConflictNotice(["index.html"]);
    expect(notice).toContain("index.html");
    expect(notice).toContain("one file");
    expect(notice).toContain("another chat");
    expect(notice).toContain("changed or removed");
  });

  test("bounds the listing instead of printing the whole tree", () => {
    const paths = Array.from({ length: 9 }, (_, index) => `src/page-${index}.tsx`);
    const notice = buildWorkspaceStaleBaseConflictNotice(paths);
    expect(notice).toContain("9 files");
    expect(notice).toContain("and 4 more");
    expect(notice).toContain("src/page-0.tsx");
    expect(notice).not.toContain("src/page-8.tsx");
  });
});

describe("buildWorkspaceRecoveredUnverifiedNotice", () => {
  test("says nothing when recovery replaced no existing file", () => {
    expect(buildWorkspaceRecoveredUnverifiedNotice(undefined)).toBeNull();
    expect(buildWorkspaceRecoveredUnverifiedNotice([])).toBeNull();
  });

  test("says the change was saved and that another chat's version, if any, is in Files history", () => {
    const notice = buildWorkspaceRecoveredUnverifiedNotice(["index.html"]);
    expect(notice).toContain("saved this turn's change to `index.html`");
    expect(notice).toContain("could not check whether another chat changed the file");
    expect(notice).toContain("history in Files");
    expect(buildWorkspaceRecoveredUnverifiedNotice(Array.from({ length: 7 }, (_, i) => `p${i}.ts`))).toContain(
      "and 2 more",
    );
  });
});

describe("buildWorkspaceRecoveredKeptNotice", () => {
  test("says nothing when recovery kept no file", () => {
    expect(buildWorkspaceRecoveredKeptNotice(undefined)).toBeNull();
    expect(buildWorkspaceRecoveredKeptNotice([])).toBeNull();
  });

  test("says the turn's version was not saved and why, and asks for a redo", () => {
    const notice = buildWorkspaceRecoveredKeptNotice(["data.bin"]);
    expect(notice).toContain("kept the project's copy of `data.bin`");
    expect(notice).toContain("did not save this turn's version");
    expect(notice).toContain("could not restore the project's copy");
    expect(notice).toContain("redo the change");
    expect(buildWorkspaceRecoveredKeptNotice(Array.from({ length: 7 }, (_, i) => `p${i}.bin`))).toContain("and 2 more");
  });
});

describe("buildWorkspaceOverwriteNotice", () => {
  test("names saved-over unsaved edits and deletes in plain words, and says nothing when none happened", () => {
    expect(buildWorkspaceOverwriteNotice({})).toBeNull();
    expect(buildWorkspaceOverwriteNotice({ overwrittenUnsavedPaths: [], overwrittenDeletedPaths: [] })).toBeNull();

    const unsaved = ["a.html", "b.css", "c.js", "d.js", "e.js", "f.js", "g.js"];
    const deleted = ["menu.html", ...Array.from({ length: 5 }, (_, index) => `old-${index}.html`)];
    const deleteLine = (name: string) =>
      `Deleted \`${name}\`, which was changed elsewhere while this chat was working. Restore it from Trash in Files.`;
    expect(buildWorkspaceOverwriteNotice({ overwrittenUnsavedPaths: unsaved, overwrittenDeletedPaths: deleted })).toBe(
      [
        "This chat saved over `a.html`, `b.css`, `c.js`, `d.js`, `e.js`, and 2 more while another chat was changing them, so the other chat's versions were replaced.",
        "",
        ...deleted.slice(0, 5).map(deleteLine),
        "…and 1 more deleted file.",
      ].join("\n"),
    );
  });

  test("a saved-over change that never reached Files is not promised a history", () => {
    expect(buildWorkspaceOverwriteNotice({ overwrittenUnsavedPaths: ["a.html", "b.css"] })).toBe(
      "This chat saved over `a.html`, `b.css` while another chat was changing them, so the other chat's versions were replaced.",
    );
  });

  test("a backtick in a file name cannot close the code span around it", () => {
    // Left unescaped, the name would end the span early and spill the rest of
    // the notice into Markdown the chat renderer interprets.
    expect(buildWorkspaceOverwriteNotice({ overwrittenUnsavedPaths: ["we`ird``name.md", "`edge"] })).toBe(
      "This chat saved over ```we`ird``name.md```, `` `edge `` while another chat was changing them, so the other chat's versions were replaced.",
    );
  });
});
