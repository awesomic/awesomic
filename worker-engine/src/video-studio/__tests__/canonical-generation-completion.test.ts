import { afterEach, describe, expect, mock, test } from "bun:test";
import { configureProbedDriveWrite } from "@/project-files/__tests__/drive-write-probe.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { completeCanonicalGeneration } from "../canonical-generation-completion.ts";

/** The owed mark `recordBootstrapSkippedRows` writes: the mirror never trashes that version. */
const OWED_MARK_SQL = "jsonb_build_object($2::text, skipped.version_id::text)";

const job = { id: "10000000-0000-4000-8000-000000000001", attempts: 2, project_id: "project", team_id: "team" };
const output = {
  shotId: "shot",
  bytes: new Uint8Array([1]),
  mimeType: "video/mp4",
  extension: "mp4",
  model: "model",
  costUsd: 0.2,
};
function fixture(status = "running", attempts = 2, commitError = false) {
  const calls: string[] = [];
  const client = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes("FOR UPDATE")) return { rows: [{ status, attempts }], rowCount: 1 };
      if (sql === "COMMIT" && commitError) throw new Error("connection lost during COMMIT");
      return { rows: [], rowCount: 1 };
    },
    release: mock(() => {}),
  };
  const writeTake = mock(async (deps: { client: unknown }) => {
    expect(deps.client).toBe(client);
    calls.push("WRITE TAKE");
    return { fileId: "file", versionId: "version", path: "take", storagePath: "key", sizeBytes: 1, created: true };
  });
  return { calls, client, writeTake, deps: { pool: { connect: async () => client } as never, writeTake } };
}

describe("canonical completion ownership", () => {
  for (const status of ["cancelled", "completed", "failed", "expired", "ambiguous", "queued", "future"]) {
    test(`does not publish for ${status}`, async () => {
      const f = fixture(status);
      expect(await completeCanonicalGeneration(f.deps, job, output)).toBeNull();
      expect(f.writeTake).not.toHaveBeenCalled();
      expect(f.calls).toContain("ROLLBACK");
    });
  }
  test("rejects a stale claim even while its replacement is running", async () => {
    const f = fixture("running", 3);
    expect(await completeCanonicalGeneration(f.deps, job, output)).toBeNull();
    expect(f.writeTake).not.toHaveBeenCalled();
  });
  test("locks before publication and commits file plus job together", async () => {
    const f = fixture("polling");
    expect(await completeCanonicalGeneration(f.deps, job, output)).toMatchObject({
      fileId: "file",
      path: "take",
      created: true,
    });
    expect(f.calls[0]).toBe("BEGIN");
    expect(f.calls[1]).toContain("FOR UPDATE");
    expect(f.calls[2]).toBe("WRITE TAKE");
    expect(f.calls[3]).toContain("result_file_id");
    expect(f.calls[4]).toBe("COMMIT");
  });
  test("uncertain commit returns no success and never deletes potentially committed bytes", async () => {
    const f = fixture("running", 2, true);
    await expect(completeCanonicalGeneration(f.deps, job, output)).rejects.toThrow("COMMIT");
    expect(f.calls.some((sql) => sql.includes("DELETE"))).toBe(false);
    expect(f.client.release).toHaveBeenCalledTimes(1);
  });
});

test("rejects oversized image stream before any accepted publication", async () => {
  const f = fixture();
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(20 * 1024 * 1024 + 1));
      controller.close();
    },
  });
  await expect(
    completeCanonicalGeneration(f.deps, job, {
      ...output,
      bytes: undefined,
      stream: oversized,
      mimeType: "image/png",
      extension: "png",
    }),
  ).rejects.toThrow("workspace file limit");
  expect(f.writeTake).not.toHaveBeenCalled();
  expect(f.calls).not.toContain("BEGIN");
});

test("rejects empty accepted output before publication", async () => {
  const f = fixture();
  await expect(completeCanonicalGeneration(f.deps, job, { ...output, bytes: new Uint8Array() })).rejects.toThrow(
    "empty",
  );
  expect(f.writeTake).not.toHaveBeenCalled();
});

describe("a take on a project VM reaches the Drive the agent works on", () => {
  const takePath = "video/assets/shots/shot/take-10000000-0000-4000-8000-000000000001.mp4";
  const driveJob = { ...job, project_id: "20000000-0000-4000-8000-000000000002" };
  function onDrive() {
    const probe = configureProbedDriveWrite(() => false);
    const f = fixture();
    f.writeTake.mockImplementation(async () => {
      f.calls.push("WRITE TAKE");
      return { fileId: "file", versionId: "version", path: takePath, storagePath: "key", sizeBytes: 1, created: true };
    });
    return { fake: probe.fake, f };
  }
  const owed = (calls: string[]) => calls.filter((sql) => sql.includes(OWED_MARK_SQL));
  afterEach(() => configureDriveWriteThrough(null));

  test("an awake VM gets the take on its Drive before the job commits, never woken for it", async () => {
    const { fake, f } = onDrive();
    await completeCanonicalGeneration(f.deps, driveJob, output);
    expect(fake.paths(driveJob.project_id)).toContain(takePath);
    // The first open is the take's lease; the probe's stand-in for the VM's curl opens its own.
    expect(fake.state.openInputs[0]?.ifAwake).toBe(true);
    expect(owed(f.calls)).toEqual([]);
    expect(f.calls.at(-1)).toBe("COMMIT");
    expect(fake.state.openLeases).toBe(0);
  });

  test("a sleeping VM leaves the take owed, so the mirror keeps it and the next attach copies it", async () => {
    const { fake, f } = onDrive();
    fake.state.unavailable = true;
    await completeCanonicalGeneration(f.deps, driveJob, output);
    expect(fake.paths(driveJob.project_id)).toEqual([]);
    expect(owed(f.calls)).toHaveLength(1);
    expect(f.calls.indexOf(owed(f.calls)[0] as string)).toBeLessThan(f.calls.indexOf("COMMIT"));
  });

  test("a large take streams onto the Drive before the job row is locked; only the rename runs under it", async () => {
    const { fake, f } = onDrive();
    const curl = fake.state.runAsApp;
    fake.state.runAsApp = async (command) => {
      f.calls.push("DRIVE STREAM");
      return curl(command);
    };
    const storage = { put: async () => ({ etag: "staged" }), delete: async () => {} } as never;
    await completeCanonicalGeneration({ ...f.deps, storage }, driveJob, {
      ...output,
      bytes: new Uint8Array(9 * 1024 * 1024),
    });
    expect(f.calls.indexOf("DRIVE STREAM")).toBeGreaterThanOrEqual(0);
    expect(f.calls.indexOf("DRIVE STREAM")).toBeLessThan(f.calls.indexOf("BEGIN"));
    expect(fake.paths(driveJob.project_id)).toContain(takePath);
    expect(fake.paths(driveJob.project_id).filter((path) => path.includes(".somic-stream-"))).toEqual([]);
    expect(owed(f.calls)).toEqual([]);
  });

  test("a small take is already staged on the Drive when the job row is locked", async () => {
    const { fake, f } = onDrive();
    let stagedAtLock: string[] = [];
    f.writeTake.mockImplementation(async () => {
      stagedAtLock = fake.paths(driveJob.project_id).filter((path) => path.includes(".somic-stream-"));
      return { fileId: "file", versionId: "version", path: takePath, storagePath: "key", sizeBytes: 1, created: true };
    });
    await completeCanonicalGeneration(f.deps, driveJob, output);
    expect(stagedAtLock).toHaveLength(1);
    expect(fake.fileBytes(driveJob.project_id, takePath)).toEqual(new Uint8Array([1]));
  });

  test("a job lost to another claim leaves no staged temp on the Drive", async () => {
    const { fake } = onDrive();
    const lost = fixture("cancelled");
    expect(await completeCanonicalGeneration(lost.deps, driveJob, output)).toBeNull();
    expect(fake.paths(driveJob.project_id).filter((path) => path.includes(".somic-stream-"))).toEqual([]);
  });
});
