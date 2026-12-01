import { describe, expect, spyOn, test } from "bun:test";
import type { Pool } from "pg";
import {
  buildCompositionHintExample,
  createDbCanonicalVideoGenerateExecutor,
  VIDEO_GENERATION_STILL_RUNNING_CODE,
} from "../mcp-video-studio.ts";

type Row = Record<string, unknown>;

function fakePool(input: {
  task: { project_id: string | null; team_id: string | null };
  projectTeam?: string;
  scopeSession?: string;
  scopeCwd?: string | null;
  jobId?: string;
  polls?: Row[];
}) {
  const calls: string[] = [];
  const queryParameters: unknown[][] = [];
  const polls = [...(input.polls ?? [])];
  const pool = {
    async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
      calls.push(sql);
      queryParameters.push(params);
      if (sql.includes("FROM tasks t"))
        return {
          rows: [
            {
              session_id: input.scopeSession ?? sessionId,
              task_id: taskId,
              team_id: input.task.team_id,
              project_id: input.task.project_id,
              created_by: userId,
              cwd_path: input.scopeCwd === undefined ? "/tmp/requesting-workspace" : input.scopeCwd,
            } as T,
          ],
        };
      if (sql.includes("v.checksum_sha256 AS sha256"))
        return {
          rows: [
            {
              job_id: input.jobId ?? jobId,
              file_id: fileId,
              version_id: versionId,
              file_path: `video/assets/shots/shot/take-${input.jobId ?? jobId}.mp4`,
              mime_type: "video/mp4",
              size_bytes: 12,
              sha256: "a".repeat(64),
              storage_path: "accepted/version",
            } as T,
          ],
        };
      if (sql.includes("SELECT team_id FROM projects"))
        return { rows: input.projectTeam ? [{ team_id: input.projectTeam } as T] : [] };
      if (sql.includes("INSERT INTO video_generation_jobs")) return { rows: [{ id: input.jobId ?? jobId } as T] };
      if (sql.includes("SELECT j.status")) return { rows: [(polls.shift() ?? { status: "queued" }) as T] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  return { pool: pool as unknown as Pool, calls, queryParameters };
}

const taskId = "10000000-0000-4000-8000-000000000001";
const sessionId = "10000000-0000-4000-8000-000000000002";
const userId = "10000000-0000-4000-8000-000000000003";
const jobId = "10000000-0000-4000-8000-000000000004";
const fileId = "10000000-0000-4000-8000-000000000005";
const versionId = "10000000-0000-4000-8000-000000000006";
const projectId = "project-1";
const teamId = "team-1";

describe("canonical video_generate_shot authorization", () => {
  for (const scope of [{ scopeSession: "another-session" }, { scopeCwd: null }]) {
    test(`refuses mismatched or missing durable session workspace ${JSON.stringify(scope)}`, async () => {
      const fake = fakePool({ task: { project_id: projectId, team_id: teamId }, projectTeam: teamId, ...scope });
      const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });
      await expect(executor.generateShot({ prompt: "a sunrise" })).rejects.toMatchObject({
        code: "VIDEO_STUDIO_SCOPE_DENIED",
      });
      expect(fake.calls.some((sql) => sql.includes("INSERT INTO video_generation_jobs"))).toBe(false);
    });
  }
  test("refuses a task with no project and does not queue a job", async () => {
    const fake = fakePool({ task: { project_id: null, team_id: teamId } });
    const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });

    await expect(executor.generateShot({ prompt: "a sunrise" })).rejects.toMatchObject({
      message: "This chat has no project; video generation works inside a project",
      code: "VIDEO_PROJECT_REQUIRED",
    });
    expect(fake.calls.some((sql) => sql.includes("INSERT INTO video_generation_jobs"))).toBe(false);
  });

  test("refuses a task whose team does not own the project and does not queue a job", async () => {
    const fake = fakePool({
      task: { project_id: projectId, team_id: teamId },
      projectTeam: "other-team",
    });
    const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });

    await expect(executor.generateShot({ prompt: "a sunrise" })).rejects.toMatchObject({
      message: "project is outside this task's team scope",
      code: "VIDEO_STUDIO_SCOPE_DENIED",
    });
    expect(fake.calls.some((sql) => sql.includes("INSERT INTO video_generation_jobs"))).toBe(false);
  });

  test("queues a canonical task job with the owning project id", async () => {
    const fake = fakePool({
      task: { project_id: projectId, team_id: teamId },
      projectTeam: teamId,
      jobId,
      polls: [{ status: "completed", result_file_id: "file-1", path: "shots/shot.mp4", size_bytes: 12 }],
    });
    const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });

    const result = await executor.generateShot({ prompt: "a sunrise", shotId: "shot-1" });
    expect(result).toMatchObject({
      project_id: "project-1",
      shot_id: "shot-1",
      file_path: `video/assets/shots/shot/take-${jobId}.mp4`,
      file_id: fileId,
      job_id: jobId,
      composition_hint: {
        path: "video/composition.json",
        note: expect.stringContaining("version-pinned remoteUrl and exact size"),
        example: buildCompositionHintExample(fileId, "shot-1", 4, { versionId, sizeBytes: 12 }),
      },
    });
    expect(fake.calls.some((sql) => sql.includes("INSERT INTO video_generation_jobs"))).toBe(true);
    const queued = fake.calls.findIndex((sql) => sql.includes("INSERT INTO video_generation_jobs"));
    expect(fake.queryParameters[queued]?.[3]).toBe(sessionId);
  });
});

describe("canonical video_generate_shot blocking result", () => {
  test("returns canonical file metadata after a completed job", async () => {
    const fake = fakePool({
      task: { project_id: projectId, team_id: teamId },
      projectTeam: teamId,
      polls: [{ status: "completed", result_file_id: "file-2", path: "shots/result.mp4", size_bytes: 42 }],
    });
    const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });

    await expect(executor.generateShot({ prompt: "a river", shotId: "shot-2" })).resolves.toMatchObject({
      project_id: "project-1",
      shot_id: "shot-2",
      file_path: `video/assets/shots/shot/take-${jobId}.mp4`,
      file_id: fileId,
      job_id: jobId,
      composition_hint: {
        path: "video/composition.json",
        note: expect.stringContaining("version-pinned remoteUrl and exact size"),
        example: buildCompositionHintExample(fileId, "shot-2", 4, { versionId, sizeBytes: 12 }),
      },
    });
  });

  test("emits the accepted version and byte size with honest landscape example defaults", async () => {
    const fake = fakePool({
      task: { project_id: projectId, team_id: teamId },
      projectTeam: teamId,
      polls: [{ status: "completed" }],
    });
    const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });
    const result = await executor.generateShot({
      prompt: "a wide river",
      shotId: "river",
      aspectRatio: "16:9",
      duration: 6,
    });
    const note = (result as { composition_hint: { note: string } }).composition_hint.note;
    expect(note).toContain("ffprobe");
    expect(note).toContain("installed file_path");
    expect(note).toContain("hasAudioTrack");
    expect(note).toContain("not measurements");
    expect(result).toMatchObject({
      delivery: { version_id: versionId, size_bytes: 12 },
      composition_hint: {
        note: expect.stringContaining("illustrative"),
        example: {
          composition: {
            compositionWidth: 1920,
            compositionHeight: 1080,
            assets: {
              [fileId]: {
                remoteUrl: `/api/files/${fileId}/stream?video_version=${versionId}`,
                size: 12,
                width: 1920,
                height: 1080,
                durationInSeconds: 6,
                hasAudioTrack: false,
              },
            },
            items: { "video-river": { width: 1920, height: 1080, durationInFrames: 180 } },
          },
        },
      },
    });
  });

  test("surfaces a failed job error without phantom success", async () => {
    const fake = fakePool({
      task: { project_id: projectId, team_id: teamId },
      projectTeam: teamId,
      polls: [{ status: "failed", error: "provider rejected the shot" }],
    });
    const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });

    await expect(executor.generateShot({ prompt: "a river" })).rejects.toMatchObject({
      message: "provider rejected the shot",
      code: "VIDEO_GENERATION_FAILED",
    });
  });

  test("says the video is still generating, and how to collect it, when the wait ends first", async () => {
    const fake = fakePool({
      task: { project_id: projectId, team_id: teamId },
      projectTeam: teamId,
      polls: [{ status: "queued" }],
    });
    const executor = createDbCanonicalVideoGenerateExecutor({ pool: fake.pool, taskId, sessionId });
    const now = spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(600_001);
    try {
      await expect(executor.generateShot({ prompt: "a river", shotId: "shot-9" })).rejects.toMatchObject({
        message: `The video is still generating; nothing failed. To wait for it, call this tool again with shot_id "${jobId}" (this job's id): that collects this same video and does not start or charge another generation.`,
        code: VIDEO_GENERATION_STILL_RUNNING_CODE,
        statusCode: 409,
      });
    } finally {
      now.mockRestore();
    }
  });
});

describe("canonical composition hint parity contract", () => {
  test("pins every field in the minimal timeline document", () => {
    const example = buildCompositionHintExample("file-1", "shot-1", 4, { versionId: "version-1", sizeBytes: 12 });

    expect(example).toEqual({
      schema_version: 1,
      composition: {
        tracks: [{ id: "video-track", items: ["video-shot-1"], hidden: false, muted: false }],
        assets: {
          "file-1": {
            id: "file-1",
            type: "video",
            filename: "take-shot-1.mp4",
            size: 12,
            remoteUrl: "/api/files/file-1/stream?video_version=version-1",
            remoteFileKey: null,
            mimeType: "video/mp4",
            durationInSeconds: 4,
            hasAudioTrack: false,
            width: 1080,
            height: 1920,
          },
        },
        items: {
          "video-shot-1": {
            id: "video-shot-1",
            type: "video",
            durationInFrames: 120,
            from: 0,
            top: 0,
            left: 0,
            width: 1080,
            height: 1920,
            opacity: 1,
            isDraggingInTimeline: false,
            borderRadius: 0,
            cropLeft: 0,
            cropTop: 0,
            cropRight: 0,
            cropBottom: 0,
            rotation: 0,
            videoStartFromInSeconds: 0,
            decibelAdjustment: 0,
            playbackRate: 1,
            audioFadeInDurationInSeconds: 0,
            audioFadeOutDurationInSeconds: 0,
            fadeInDurationInSeconds: 0,
            fadeOutDurationInSeconds: 0,
            assetId: "file-1",
            keepAspectRatio: true,
            sourceShotId: "shot-1",
          },
        },
        fps: 30,
        compositionWidth: 1080,
        compositionHeight: 1920,
        deletedAssets: [],
      },
    });
  });
});
