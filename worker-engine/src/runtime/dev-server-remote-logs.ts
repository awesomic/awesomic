/**
 * Turn raw runner log chunks (fetched over RPC when the local dev-server manager
 * record is gone — e.g. after a worker restart or from another worker) into the
 * UI's log-line shape.
 *
 * The runner stores logs as un-line-buffered decoder chunks, so a secret can
 * straddle two chunks. We MUST reassemble whole lines BEFORE redacting (the
 * §4-local path does the same via consumeProcessStream) — redacting per raw chunk
 * would let a token split across a chunk boundary slip through into the API
 * response. Reassembly is per stream so a stdout chunk never fuses with a stderr
 * chunk mid-line.
 */

import { redactRuntimeSecrets } from "./redact-runtime-secrets.ts";

export interface RunnerLogChunk {
  stream: "stdout" | "stderr";
  data: string;
}

export interface RemoteDevServerLogLine {
  stream: "stdout" | "stderr";
  text: string;
  ts: string;
}

const MAX_LINE_CHARS = 2_000;

/** Reassemble chunked runner output into whole lines, per stream, in arrival order. */
export function reassembleRunnerLogLines(
  chunks: RunnerLogChunk[],
): Array<{ stream: "stdout" | "stderr"; text: string }> {
  const pending: Record<"stdout" | "stderr", string> = { stdout: "", stderr: "" };
  const lines: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
  for (const chunk of chunks) {
    pending[chunk.stream] += chunk.data;
    const parts = pending[chunk.stream].split("\n");
    pending[chunk.stream] = parts.pop() ?? "";
    for (const part of parts) lines.push({ stream: chunk.stream, text: part });
  }
  for (const stream of ["stdout", "stderr"] as const) {
    if (pending[stream]) lines.push({ stream, text: pending[stream] });
  }
  return lines;
}

/**
 * Reassemble → redact (whole lines) → cap → tail. `nowIso` is injected so the
 * synthesized timestamps are deterministic in tests.
 */
export function toRemoteDevServerLogLines(
  chunks: RunnerLogChunk[],
  nowIso: string,
  maxLines: number,
): RemoteDevServerLogLine[] {
  const out: RemoteDevServerLogLine[] = [];
  for (const { stream, text } of reassembleRunnerLogLines(chunks)) {
    const trimmed = text.replace(/\r/g, "").trimEnd();
    if (!trimmed) continue;
    out.push({ stream, text: redactRuntimeSecrets(trimmed).slice(0, MAX_LINE_CHARS), ts: nowIso });
  }
  return out.slice(-maxLines);
}
