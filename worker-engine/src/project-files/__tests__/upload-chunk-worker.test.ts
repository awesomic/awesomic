import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { PgPool } from "@/db/pool.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { publicAssemblyError, startUploadChunkWorker } from "../upload-chunk-worker.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const FILE_ID = "22222222-2222-4222-8222-222222222222";

describe("upload chunk worker lifecycle", () => {
  test("shutdown drains claimed cleanup and deletes only manifest keys", async () => {
    let offered = false;
    let terminal = false;
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    const deleted: string[] = [];
    const query = async (sql: string) => {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 };
      if (sql.includes("DELETE FROM project_file_upload_sessions s USING expired")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("s.state='assembly_queued'") && sql.includes("FOR UPDATE OF s")) {
        if (offered) return { rows: [], rowCount: 0 };
        offered = true;
        return {
          rows: [{ id: SESSION_ID, work: "cleanup", terminal_error: null }],
          rowCount: 1,
        };
      }
      if (sql.includes("UPDATE project_file_upload_sessions") && sql.includes("RETURNING id AS session_id")) {
        return {
          rows: [
            {
              session_id: SESSION_ID,
              file_id: FILE_ID,
              project_id: "p",
              uploader_id: "u",
              declared_size_bytes: 4,
              fence_token: "f",
              state: "cleanup_queued",
              error_code: null,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("UNION SELECT candidate_key"))
        return {
          rows: [{ storage_key: "part-key" }, { storage_key: "candidate-key" }],
          rowCount: 2,
        };
      if (
        sql.includes("DELETE FROM project_file_upload_chunks WHERE session_id=$1") ||
        sql.includes("DELETE FROM project_file_upload_assembly_attempts WHERE session_id=$1")
      ) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }], rowCount: 1 };
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
      if (sql.includes("SELECT set_config")) return { rows: [{ set_config: "on" }], rowCount: 1 };
      if (sql.includes("SET state=$2") && sql.includes("RETURNING file_id")) {
        terminal = true;
        return { rows: [{ file_id: FILE_ID }], rowCount: 1 };
      }
      if (sql.includes("UPDATE project_files SET upload_status='failed'")) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected SQL: ${sql}`);
    };
    const pool = {
      query,
      async connect() {
        return { query, release() {} };
      },
    } as unknown as PgPool;
    const storage = {
      kind: "local",
      async delete(key: string) {
        deleted.push(key);
        if (key === "part-key") await deleteGate;
      },
    } as unknown as StorageDriver;
    const worker = startUploadChunkWorker({
      pool,
      storage,
      pollIntervalMs: 5,
      concurrency: 1,
    });
    await Bun.sleep(15);
    let drained = false;
    const shutdown = worker.shutdown().then(() => {
      drained = true;
    });
    await Bun.sleep(5);
    expect(drained).toBe(false);
    releaseDelete();
    await shutdown;
    expect(terminal).toBe(true);
    expect(deleted).toEqual(["part-key", "candidate-key"]);
  });
});

/**
 * `image/svg+xml` is accepted on upload only because the server reject-validates
 * it at ingest: the declared MIME is client-controlled, so a stored SVG that was
 * never validated is a script the next viewer runs. The one-shot route has always
 * called `prepareSvgUploadBytes`; when assembly moved into this worker, that call
 * had to move with it, or chunked uploads would become the unvalidated way in.
 *
 * Asserted against the shipped source rather than a re-implementation: the point
 * is that the call site exists on the assembly path and that what reaches storage
 * — and what the digest is computed from — is the validated output, not the raw
 * bytes the client sent.
 */
describe("chunk assembly keeps SVG reject-validation", () => {
  const source = readFileSync(new URL("../upload-chunk-worker.ts", import.meta.url), "utf8");

  test("the assembly path validates SVG before storing it", () => {
    expect(source).toContain("prepareSvgUploadBytes");
    const call = source.indexOf("await prepareSvgUploadBytes(");
    const put = source.indexOf("storage.put(candidate");
    expect(call).toBeGreaterThan(-1);
    expect(put).toBeGreaterThan(call);
  });

  test("storage receives the validated bytes, never the raw ones", () => {
    expect(source).toContain("const output = safeSvgBody ?? measured;");
    expect(source).toContain("storage.put(candidate, output");
  });

  test("the verified digest is taken from the validated bytes", () => {
    // Hashing the raw input while storing the sanitized output would make every
    // SVG fail assembly verification — or, worse, invite someone to "fix" it by
    // storing the raw bytes instead.
    expect(source).toContain('createHash("sha256").update(safeSvg).digest("hex")');
  });

  test("a rejected SVG fails the upload instead of being stored", async () => {
    const { prepareSvgUploadBytes } = await import("@/api/routes/files-helpers.ts");
    const hostile = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const body = new Response(hostile).body;
    if (!body) throw new Error("missing body");
    await expect(prepareSvgUploadBytes("image/svg+xml", body)).rejects.toThrow(/invalid_svg/);
  });
});

/**
 * A Files upload on a project VM streams up to 2 GiB onto the Drive. Inside the
 * activation transaction that held the session and file rows (and, through the
 * per-path refresh on dispose, waited on them from another connection), so the
 * copy runs before BEGIN and the refresh after the transaction ends.
 */
describe("upload activation copies to the Drive outside its transaction", () => {
  const source = readFileSync(new URL("../upload-chunk-worker.ts", import.meta.url), "utf8");
  const activate = source.slice(
    source.indexOf("async function activate("),
    source.indexOf("async function failClaim("),
  );

  test("the Drive write opens and streams before BEGIN, and nothing opens it inside", () => {
    const open = activate.indexOf("openBackgroundFilesWrite(");
    const stream = activate.indexOf(".stageStored(");
    const begin = activate.indexOf('client.query("BEGIN")');
    expect(open).toBeGreaterThan(-1);
    expect(stream).toBeGreaterThan(open);
    expect(begin).toBeGreaterThan(stream);
    expect(activate.indexOf("FilesWrite(", begin)).toBe(-1);
  });

  test("the row claims its free name after the locked path recheck, and the bytes land only after COMMIT", () => {
    const recheck = activate.indexOf("plannedPath !== (await resolveFolderChildDrivePath(client");
    const claimName = activate.indexOf(".freeName(");
    const commit = activate.indexOf('client.query("COMMIT")');
    expect(recheck).toBeGreaterThan(activate.indexOf("FOR UPDATE OF f"));
    expect(claimName).toBeGreaterThan(recheck);
    expect(commit).toBeGreaterThan(claimName);
    expect(activate.indexOf("placeClaimedUpload(", commit)).toBeGreaterThan(commit);
    // The one Drive rename of the staged bytes is inside that post-COMMIT step.
    expect(activate.indexOf(".placeStaged(")).toBeGreaterThan(activate.indexOf("async function placeClaimedUpload("));
  });
});

describe("publicAssemblyError keeps the SVG rejection reason", () => {
  test("a known validator reason reaches the upload toast", () => {
    for (const reason of [
      "disallowed content in <style> element",
      "disallowed content in style attribute",
      "unsafe reference in xlink:href",
      "forbidden element: script",
      "event handler attribute: onload",
      "file exceeds the SVG size limit",
    ]) {
      expect(publicAssemblyError(new Error(`invalid_svg: ${reason}`))).toBe(`invalid_svg: ${reason}`);
    }
  });

  test("every reason the validator really produces survives, matching the direct upload path", async () => {
    const { prepareSvgUploadBytes } = await import("@/api/routes/files-helpers.ts");
    const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
    for (const input of [
      "<html></html>",
      svg("<script>alert(1)</script>"),
      svg("<iframe></iframe>"),
      svg('<rect onmouseover2="x"/>'),
      svg('<image href="https://evil.example/x.png"/>'),
      svg('<rect style="fill:url(https://evil.example/x)"/>'),
      svg("<style>.a{fill:url(https://evil.example/x)}</style>"),
    ]) {
      const body = new Response(input).body;
      if (!body) throw new Error("missing body");
      const error = await prepareSvgUploadBytes("image/svg+xml", body).then(
        () => new Error("accepted"),
        (e: Error) => e,
      );
      expect(error.message).toStartWith("invalid_svg: ");
      expect(publicAssemblyError(error)).toBe(error.message);
    }
  });

  test("an Illustrator file that is not PDF-compatible keeps its own code, which the composer maps to its copy", async () => {
    const { ILLUSTRATOR_NOT_PDF_COMPATIBLE } = await import("@/api/routes/files-helpers.ts");
    expect(publicAssemblyError(new Error(ILLUSTRATOR_NOT_PDF_COMPATIBLE))).toBe(ILLUSTRATOR_NOT_PDF_COMPATIBLE);
    // The UI matches this wire code by value; a rename on either side would
    // silently drop the Illustrator copy and bring Retry back.
    const composer = readFileSync(
      new URL("../../../../ui/src/components/prompt/use-prompt-attachment-uploads.ts", import.meta.url),
      "utf8",
    );
    expect(composer).toContain(`code === "${ILLUSTRATOR_NOT_PDF_COMPATIBLE}"`);
  });

  test("anything that could echo file content collapses to the bare code", () => {
    expect(publicAssemblyError(new Error("invalid_svg: svg parse error: Unexpected <b>secret</b>"))).toBe(
      "invalid_svg",
    );
    expect(publicAssemblyError(new Error(`invalid_svg: event handler attribute: on${"x".repeat(200)}`))).toBe(
      "invalid_svg",
    );
    expect(publicAssemblyError(new Error("invalid_svg: forbidden element: script <img>"))).toBe("invalid_svg");
    expect(publicAssemblyError(new Error("invalid_svg"))).toBe("invalid_svg");
  });
});
