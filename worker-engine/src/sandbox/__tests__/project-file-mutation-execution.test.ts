import { describe, expect, test } from "bun:test";
import type { ProjectFileMutationFilesystemProof } from "@/project-files/agent-project-file-organize.ts";
import {
  type ProjectFileWorkspaceOperation,
  runProjectFileWorkspaceMutation,
} from "../project-file-mutation-execution.ts";

/** What the attestor returns after removing a file: the identity it removed. */
function deleteProof(): ProjectFileMutationFilesystemProof {
  return {
    kind: "workspace_deleted",
    workspacePath: "Research/Competitors/landscape.csv",
    sizeBytes: 130,
    sha256: "a".repeat(64),
    beforeIdentity: { dev: "1", ino: "2" },
    afterState: "absent",
    attestedBy: "host",
  } as unknown as ProjectFileMutationFilesystemProof;
}

/** What the attestor returns when the file was already gone: nothing was removed. */
function alreadyAbsentProof(): ProjectFileMutationFilesystemProof {
  const { beforeIdentity: _removed, ...proof } = deleteProof() as unknown as Record<string, unknown>;
  return proof as unknown as ProjectFileMutationFilesystemProof;
}

/** Records the attestor calls so ordering against finalize is observable. */
function recorder(behaviour: (op: ProjectFileWorkspaceOperation, call: number) => Promise<unknown>) {
  const calls: string[] = [];
  let call = 0;
  return {
    calls,
    execute: async (op: ProjectFileWorkspaceOperation) => {
      call += 1;
      calls.push(op);
      return (await behaviour(op, call)) as ProjectFileMutationFilesystemProof;
    },
    finalize: async () => {
      calls.push("finalize");
    },
  };
}

describe("runProjectFileWorkspaceMutation", () => {
  test("a successful delete returns the proof and does not compensate", async () => {
    const r = recorder(async () => deleteProof());
    const execution = await runProjectFileWorkspaceMutation({
      operation: "delete",
      execute: r.execute,
      finalize: r.finalize,
    });
    expect(execution.filesystemProof).toMatchObject({ afterState: "absent" });
    expect(r.calls).toEqual(["delete"]);
  });

  test("a delete that fails AFTER mutating the workspace still restores the file", async () => {
    // The regression: the attestor removed the file, then the proof failed to
    // parse. The caller never gets a handle, so if the inverse is not attempted
    // here the sandbox copy is simply gone while the durable row stays active.
    const r = recorder(async (op) => {
      if (op === "delete") throw new Error("proof unparseable");
      return deleteProof();
    });
    await expect(
      runProjectFileWorkspaceMutation({ operation: "delete", execute: r.execute, finalize: r.finalize }),
    ).rejects.toThrow("proof unparseable");
    expect(r.calls).toEqual(["delete", "restore", "finalize"]);
  });

  test("the inverse runs before finalize, while the durable bytes are still staged", async () => {
    // finalize() removes the staged content the restore needs; if the order
    // ever flips, compensation silently becomes impossible.
    const r = recorder(async (op) => {
      if (op === "delete") throw new Error("boom");
      return deleteProof();
    });
    await expect(
      runProjectFileWorkspaceMutation({ operation: "delete", execute: r.execute, finalize: r.finalize }),
    ).rejects.toThrow("boom");
    expect(r.calls.indexOf("restore")).toBeLessThan(r.calls.indexOf("finalize"));
  });

  test("a failed inverse never replaces the original failure", async () => {
    const r = recorder(async () => {
      throw new Error("original attestor failure");
    });
    await expect(
      runProjectFileWorkspaceMutation({ operation: "delete", execute: r.execute, finalize: r.finalize }),
    ).rejects.toThrow("original attestor failure");
    expect(r.calls).toEqual(["delete", "restore", "finalize"]);
  });

  test("a failed restore is NOT compensated, because a blind delete needs the identity guard", async () => {
    // Undoing a restore means deleting, and the identity that makes a delete
    // safe comes from the proof this path failed to produce.
    const r = recorder(async () => {
      throw new Error("restore failed");
    });
    await expect(
      runProjectFileWorkspaceMutation({ operation: "restore", execute: r.execute, finalize: r.finalize }),
    ).rejects.toThrow("restore failed");
    expect(r.calls).toEqual(["restore", "finalize"]);
  });

  test("compensating a delete that found the file already gone writes nothing back", async () => {
    const r = recorder(async () => alreadyAbsentProof());
    const execution = await runProjectFileWorkspaceMutation({
      operation: "delete",
      execute: r.execute,
      finalize: r.finalize,
    });
    await execution.compensate();
    expect(r.calls).toEqual(["delete"]);
  });

  test("the returned compensate inverts each direction", async () => {
    const forDelete = recorder(async () => deleteProof());
    const deleteExecution = await runProjectFileWorkspaceMutation({
      operation: "delete",
      execute: forDelete.execute,
      finalize: forDelete.finalize,
    });
    await deleteExecution.compensate();
    expect(forDelete.calls).toEqual(["delete", "restore"]);

    const forRestore = recorder(async () => deleteProof());
    const restoreExecution = await runProjectFileWorkspaceMutation({
      operation: "restore",
      execute: forRestore.execute,
      finalize: forRestore.finalize,
    });
    await restoreExecution.compensate();
    expect(forRestore.calls).toEqual(["restore", "delete"]);
  });
});
