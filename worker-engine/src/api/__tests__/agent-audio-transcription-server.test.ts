import { afterEach, describe, expect, mock, test } from "bun:test";
import { fetchInProcess } from "@/__tests__/in-process-fetch.ts";
import { createServer, type ServerDeps, type ServerInstance } from "@/api/server.ts";

let server: ServerInstance | null = null;

afterEach(() => {
  server?.stop();
  server = null;
});

function createTestServer(): ServerInstance {
  const pool = {
    query: mock(async () => ({
      rows: [
        {
          user_id: "user-1",
          email: "user@example.com",
          name: "User",
          user_role: "user",
          team_id: "team-1",
          team_name: "Team",
          team_role: "member",
        },
      ],
    })),
  };
  return createServer({
    pool: pool as unknown as ServerDeps["pool"],
    redis: {
      set: async () => "OK",
      eval: async () => 1,
    } as unknown as ServerDeps["redis"],
    eventBus: {} as ServerDeps["eventBus"],
    eventStore: {} as ServerDeps["eventStore"],
    port: 0,
    requireAuth: true,
    openAiApiKey: "test-openai-key",
    audioTranscriptionUsageStore: {
      findStandaloneAudioTranscriptionUsage: async () => ({
        transcript: "Persisted transcript",
        durationSeconds: 3,
        costUsd: 0.0003,
      }),
      insertStandaloneAudioTranscriptionUsage: async () => null,
    },
  });
}

describe("audio transcription server route", () => {
  test("POST /agent/audio/transcriptions is authenticated", async () => {
    server = createTestServer();
    const response = await fetchInProcess(server, "/agent/audio/transcriptions", {
      method: "POST",
      headers: { "Content-Type": "audio/webm", "Idempotency-Key": "recording-1" },
      body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
    });
    expect(response.status).toBe(401);
  });

  test("POST /agent/audio/transcriptions dispatches to the mounted handler", async () => {
    server = createTestServer();
    const response = await fetchInProcess<{ text: string; idempotency_replay: boolean }>(
      server,
      "/agent/audio/transcriptions",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer session-token",
          "Content-Type": "audio/webm",
          "Idempotency-Key": "recording-1",
        },
        body: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
      },
    );
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ text: "Persisted transcript", idempotency_replay: true });
  });
});
