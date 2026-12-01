import type { AuthContext } from "@/api/middleware/auth.ts";
import { jsonResponse } from "@/api/utils.ts";
import { AUDIO_TRANSCRIPTION_MAX_BYTES, validateAudioUpload } from "@/audio/audio-policy.ts";
import {
  transcribeWithWhisper,
  WHISPER_COST_USD_PER_MINUTE,
  WHISPER_MODEL,
  type WhisperTranscription,
} from "@/audio/openai-whisper.ts";
import type { AudioTranscriptionLock } from "@/audio/redis-idempotency-lock.ts";
import type { PgPool } from "@/db/pool.ts";
import type { StandaloneAudioTranscriptionUsage, StandaloneAudioUsageStore } from "@/monitoring/usage-store.ts";
import { accessRoleAllows, resolveProjectAccess } from "@/projects/collaboration.ts";
import { isValidUUID, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";

const MAX_IDEMPOTENCY_KEY_LENGTH = 200;

export type AudioTranscriptionUsageStore = StandaloneAudioUsageStore;

export interface AudioTranscriptionHandlerDeps {
  pool: Pick<PgPool, "query">;
  getApiKey(): string;
  checkQuota?: (userId: string, teamId?: string | null) => Promise<{ allowed: boolean }>;
  usageStore: AudioTranscriptionUsageStore;
  lock: AudioTranscriptionLock;
  transcribe?: typeof transcribeWithWhisper;
}

function idempotencyKey(req: Request): string {
  const key = req.headers.get("Idempotency-Key")?.trim() ?? "";
  if (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new ValidationError(`Idempotency-Key must be between 1 and ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, {
      "Idempotency-Key": "invalid length",
    });
  }
  return key;
}

/**
 * Dictation inside a project pays like the person's turns there (`project_payer_team_id`,
 * migration 429): a cross-team collaborator spends the project team's quota, a platform
 * admin or a designer their own team's (#4594). An admin with no team of their own is
 * answered with none and checked on their own account, never the project's team.
 */
async function billedTeamId(pool: Pick<PgPool, "query">, req: Request, ctx: AuthContext): Promise<string | null> {
  const projectId = new URL(req.url).searchParams.get("project_id");
  if (projectId === null) return ctx.teamId;
  if (!isValidUUID(projectId)) {
    throw new ValidationError("project_id must be a valid UUID", { project_id: "invalid" });
  }
  const access = await resolveProjectAccess(pool, projectId, ctx);
  if (!access || !accessRoleAllows(access.role, "edit")) throw new NotFoundError("project", "not_found");
  const { rows } = await pool.query<{ team_id: string | null }>(
    "SELECT project_payer_team_id($1::uuid, $2::uuid)::text AS team_id",
    [projectId, ctx.userId],
  );
  return rows[0]?.team_id ?? null;
}

function usageResponse(usage: StandaloneAudioTranscriptionUsage, replay: boolean, language: string | null = null) {
  return jsonResponse({
    text: usage.transcript,
    duration_seconds: usage.durationSeconds,
    language,
    model: WHISPER_MODEL,
    idempotency_replay: replay,
  });
}

async function readAudio(req: Request): Promise<{ bytes: Uint8Array; extension: string; mimeType: string }> {
  const declaredLength = Number(req.headers.get("Content-Length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > AUDIO_TRANSCRIPTION_MAX_BYTES) {
    throw new WorkerError(
      `Audio exceeds the ${AUDIO_TRANSCRIPTION_MAX_BYTES}-byte limit`,
      "AUDIO_TRANSCRIPTION_TOO_LARGE",
      413,
    );
  }
  if (!req.body) throw new ValidationError("Audio body is required");
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > AUDIO_TRANSCRIPTION_MAX_BYTES) {
      await reader.cancel();
      throw new WorkerError(
        `Audio exceeds the ${AUDIO_TRANSCRIPTION_MAX_BYTES}-byte limit`,
        "AUDIO_TRANSCRIPTION_TOO_LARGE",
        413,
      );
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, ...validateAudioUpload(req.headers.get("Content-Type") ?? "", bytes) };
}

function transcriptionCost(durationSeconds: number): number {
  return Number(((durationSeconds / 60) * WHISPER_COST_USD_PER_MINUTE).toFixed(8));
}

export function createAgentAudioTranscriptionHandler(deps: AudioTranscriptionHandlerDeps) {
  return async function handleAgentAudioTranscription(req: Request, ctx: AuthContext): Promise<Response> {
    const key = idempotencyKey(req);
    const teamId = await billedTeamId(deps.pool, req, ctx);
    const lookup = { userId: ctx.userId, idempotencyKey: key };
    const existing = await deps.usageStore.findStandaloneAudioTranscriptionUsage(lookup);
    if (existing) return usageResponse(existing, true);

    const apiKey = deps.getApiKey().trim();
    if (!apiKey) {
      throw new WorkerError("Audio transcription is not configured", "AUDIO_TRANSCRIPTION_NOT_CONFIGURED", 503);
    }
    const audio = await readAudio(req);
    if (deps.checkQuota) {
      const quota = await deps.checkQuota(ctx.userId, teamId);
      if (!quota.allowed) {
        throw new WorkerError("Usage limit reached", "BILLING_QUOTA_EXCEEDED", 402);
      }
    }

    return deps.lock.runExclusive(`${ctx.userId}:${key}`, async () => {
      const concurrent = await deps.usageStore.findStandaloneAudioTranscriptionUsage(lookup);
      if (concurrent) return usageResponse(concurrent, true);

      // Once provider work starts, finish the matching usage insert even if the client disconnects.
      const transcription: WhisperTranscription = await (deps.transcribe ?? transcribeWithWhisper)({
        apiKey,
        ...audio,
      });
      const inserted = await deps.usageStore.insertStandaloneAudioTranscriptionUsage({
        ...lookup,
        teamId,
        transcript: transcription.text,
        durationSeconds: transcription.durationSeconds,
        costUsd: transcriptionCost(transcription.durationSeconds),
      });
      if (!inserted) {
        throw new WorkerError(
          "Audio transcription usage could not be recorded",
          "AUDIO_TRANSCRIPTION_USAGE_RECORD_FAILED",
          500,
        );
      }
      return usageResponse(inserted, false, transcription.language);
    });
  };
}
