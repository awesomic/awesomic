import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseGeneratedMediaReceipt } from "../agent-broker-contract.ts";
import { installGeneratedMedia, readGeneratedMediaBytes } from "../generated-media-delivery.ts";

const bytes = Buffer.from("accepted generated clip bytes");
const receipt = {
  job_id: "11111111-1111-4111-8111-111111111111",
  file_id: "22222222-2222-4222-8222-222222222222",
  version_id: "33333333-3333-4333-8333-333333333333",
  file_path: "video/assets/shots/sunrise/take-11111111-1111-4111-8111-111111111111.mp4",
  mime_type: "video/mp4" as const,
  size_bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
};
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
async function root() {
  const value = await mkdtemp(join(tmpdir(), "generated-media-"));
  roots.push(value);
  return value;
}
function stream(value = bytes) {
  const body = new Response(value).body;
  if (!body) throw new Error("Fixture body missing");
  return body;
}

test("installs accepted non-empty bytes into the requesting workspace before returning", async () => {
  const cwd = await root();
  await installGeneratedMedia(cwd, receipt, await readGeneratedMediaBytes(stream(), receipt));
  expect(await readFile(join(cwd, receipt.file_path))).toEqual(bytes);
});

test("rejects corrupt, truncated, oversized and empty transfers", async () => {
  for (const value of [Buffer.from("wrong"), bytes.subarray(1), Buffer.concat([bytes, bytes]), Buffer.alloc(0)]) {
    await expect(readGeneratedMediaBytes(stream(value), receipt)).rejects.toThrow();
  }
  expect(() => parseGeneratedMediaReceipt({ ...receipt, size_bytes: 512 * 1024 * 1024 })).not.toThrow();
  expect(() => parseGeneratedMediaReceipt({ ...receipt, size_bytes: 512 * 1024 * 1024 + 1 })).toThrow();
});

test("refuses arbitrary paths and extra storage selectors at the wire boundary", () => {
  for (const file_path of ["/tmp/escape.mp4", "video/../escape.mp4", "video/assets/shots/sunrise/other.mp4"]) {
    expect(() => parseGeneratedMediaReceipt({ ...receipt, file_path })).toThrow();
  }
  expect(() => parseGeneratedMediaReceipt({ ...receipt, storage_path: "private/key" })).toThrow();
});

test("a take the worker already put on this workspace's Drive counts as delivered", async () => {
  // On a project VM the Drive is the turn's workspace, and the worker places the
  // accepted take there at the same path before the job reads as completed.
  const cwd = await root();
  await mkdir(join(cwd, dirname(receipt.file_path)), { recursive: true });
  await writeFile(join(cwd, receipt.file_path), bytes);
  await installGeneratedMedia(cwd, receipt, bytes);
  expect(await readFile(join(cwd, receipt.file_path))).toEqual(bytes);
});

test("never replaces a different file at the take's path or follows a symlink outside the requesting workspace", async () => {
  const cwd = await root();
  await mkdir(join(cwd, dirname(receipt.file_path)), { recursive: true });
  const different = Buffer.alloc(bytes.length, 0x61);
  await writeFile(join(cwd, receipt.file_path), different);
  await expect(installGeneratedMedia(cwd, receipt, bytes)).rejects.toMatchObject({ code: "EEXIST" });
  expect(await readFile(join(cwd, receipt.file_path))).toEqual(different);
  const linked = await root();
  const target = await root();
  await mkdir(join(linked, dirname(receipt.file_path)), { recursive: true });
  await writeFile(join(target, "take.mp4"), bytes);
  await symlink(join(target, "take.mp4"), join(linked, receipt.file_path));
  await expect(installGeneratedMedia(linked, receipt, bytes)).rejects.toMatchObject({ code: "EEXIST" });
  // A FIFO at the path is refused at once, never waited on.
  const piped = await root();
  await mkdir(join(piped, dirname(receipt.file_path)), { recursive: true });
  expect(Bun.spawnSync(["mkfifo", join(piped, receipt.file_path)]).exitCode).toBe(0);
  await expect(installGeneratedMedia(piped, receipt, bytes)).rejects.toMatchObject({ code: "EEXIST" });
  const second = await root();
  const outside = await root();
  await symlink(outside, join(second, "video"));
  await writeFile(join(outside, "sentinel"), "keep");
  await expect(installGeneratedMedia(second, receipt, bytes)).rejects.toThrow();
  expect(await readFile(join(outside, "sentinel"), "utf8")).toBe("keep");
});

test("binary broker transport pins the requested identity and installs before resolving", async () => {
  const { deliverBrokerGeneratedMedia } = await import("../generated-media-delivery.ts");
  const { VIDEO_STUDIO_RESULT_HEADER, VIDEO_STUDIO_READ_RESULT_ACTION } = await import("../agent-broker-contract.ts");
  const cwd = await root();
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      requests++;
      expect(request.headers.get("Authorization")).toBe("Bearer synthetic-video-token");
      expect(await request.json()).toEqual({
        action: VIDEO_STUDIO_READ_RESULT_ACTION,
        input: {
          job_id: receipt.job_id,
          file_id: receipt.file_id,
          version_id: receipt.version_id,
        },
      });
      return new Response(bytes, { headers: { [VIDEO_STUDIO_RESULT_HEADER]: JSON.stringify(receipt) } });
    },
  });
  try {
    await deliverBrokerGeneratedMedia(receipt, {
      brokerUrl: server.url.href,
      brokerToken: "synthetic-video-token",
      sessionId: receipt.job_id,
      workspaceCwd: cwd,
    });
    expect(await readFile(join(cwd, receipt.file_path))).toEqual(bytes);
    expect(requests).toBe(1);
  } finally {
    await server.stop(true);
  }
});

test("sandbox delivery succeeds when the worker's Drive placement already put the take in the workspace", async () => {
  const { deliverBrokerGeneratedMedia } = await import("../generated-media-delivery.ts");
  const { VIDEO_STUDIO_RESULT_HEADER } = await import("../agent-broker-contract.ts");
  const cwd = await root();
  await mkdir(join(cwd, dirname(receipt.file_path)), { recursive: true });
  await writeFile(join(cwd, receipt.file_path), bytes);
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      requests++;
      return new Response(bytes, { headers: { [VIDEO_STUDIO_RESULT_HEADER]: JSON.stringify(receipt) } });
    },
  });
  try {
    await deliverBrokerGeneratedMedia(receipt, {
      brokerUrl: server.url.href,
      brokerToken: "synthetic",
      sessionId: receipt.job_id,
      workspaceCwd: cwd,
    });
    expect(await readFile(join(cwd, receipt.file_path))).toEqual(bytes);
    // The take is already in place: no broker download that could time out.
    expect(requests).toBe(0);
  } finally {
    await server.stop(true);
  }
});

test("failed binary delivery never submits a replacement generation", async () => {
  const { deliverBrokerGeneratedMedia, generatedMediaDeliveryFailure } = await import("../generated-media-delivery.ts");
  const cwd = await root();
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      requests++;
      return new Response("unavailable", { status: 409 });
    },
  });
  try {
    await expect(
      deliverBrokerGeneratedMedia(receipt, {
        brokerUrl: server.url.href,
        brokerToken: "synthetic",
        sessionId: receipt.job_id,
        workspaceCwd: cwd,
      }),
    ).rejects.toThrow();
    expect(requests).toBe(1);
    expect(generatedMediaDeliveryFailure(receipt)).toMatchObject({
      job_id: receipt.job_id,
      version_id: receipt.version_id,
      file_path: receipt.file_path,
    });
    expect(String(generatedMediaDeliveryFailure(receipt).message)).toContain(
      `in the project's Files at ${receipt.file_path}`,
    );
    // Only a code crosses to the agent, never a message that could name a storage key.
    const storageError = Object.assign(new Error("NoSuchKey teams/t/projects/p/files/f"), { code: "NoSuchKey" });
    expect(generatedMediaDeliveryFailure(receipt, storageError)).toMatchObject({ delivery_error_code: "NoSuchKey" });
    expect(JSON.stringify(generatedMediaDeliveryFailure(receipt, storageError))).not.toContain("teams/");
    expect(generatedMediaDeliveryFailure(receipt, new Error("teams/t/key"))).not.toHaveProperty("delivery_error_code");
    expect(
      generatedMediaDeliveryFailure(receipt, AbortSignal.timeout(0).reason ?? new DOMException("t", "TimeoutError")),
    ).toMatchObject({
      delivery_error_code: "TimeoutError",
    });
    expect(await Bun.file(join(cwd, receipt.file_path)).exists()).toBe(false);
  } finally {
    await server.stop(true);
  }
});

test("sandbox-bundled delivery finds the existing packaged anchored byte writer", async () => {
  const { copyFile } = await import("node:fs/promises");
  const packageRoot = await root();
  const cwd = await root();
  const built = await Bun.build({
    entrypoints: [new URL("../generated-media-delivery.ts", import.meta.url).pathname],
    outdir: packageRoot,
    target: "bun",
  });
  expect(built.success).toBe(true);
  await copyFile(
    new URL("../../tools/imagegen/anchored-image-write.py", import.meta.url),
    join(packageRoot, "anchored-image-write.py"),
  );
  const bundled = (await import(
    join(packageRoot, "generated-media-delivery.js")
  )) as typeof import("../generated-media-delivery.ts");
  await bundled.installGeneratedMedia(cwd, receipt, bytes);
  expect(await readFile(join(cwd, receipt.file_path))).toEqual(bytes);
});

test("host generation refuses a cwd different from the durable requesting session", async () => {
  const { assertHostGenerationWorkspace } = await import("../canonical-generation-result.ts");
  const claimed = await root();
  const other = await root();
  const pool = {
    query: async (sql: string) => ({
      rows: sql.includes("FROM tasks t")
        ? [
            {
              session_id: receipt.job_id,
              task_id: receipt.file_id,
              team_id: receipt.version_id,
              project_id: receipt.version_id,
              created_by: receipt.job_id,
              cwd_path: claimed,
            },
          ]
        : [{ team_id: receipt.version_id }],
    }),
  };
  await expect(
    assertHostGenerationWorkspace(pool as never, {
      sessionId: receipt.job_id,
      taskId: receipt.file_id,
      workspaceCwd: other,
    }),
  ).rejects.toMatchObject({ code: "VIDEO_STUDIO_SCOPE_DENIED" });
  await assertHostGenerationWorkspace(pool as never, {
    sessionId: receipt.job_id,
    taskId: receipt.file_id,
    workspaceCwd: claimed,
  });
});
