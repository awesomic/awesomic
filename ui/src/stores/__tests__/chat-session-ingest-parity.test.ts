/**
 * The store keeps id/seq indexes and derived files across appends instead of
 * rebuilding them from the whole history on every batch. These tests drive it
 * with random batches — clean tail appends, replays, replacements, seq
 * collisions, out-of-order and foreign-session envelopes, cache restores — and
 * compare every step with the full-rebuild reference the store used to run.
 */
import { afterEach, describe, expect, it } from "bun:test";
import type { AgentEventEnvelope, AgentSessionStatus } from "../../api/agent-session";
import { type FileWriteEntry, SETTLED_RUN_STATUSES, useChatSessionStore } from "../chat-session-store";

afterEach(() => useChatSessionStore.getState().reset());

interface Reference {
  envelopes: AgentEventEnvelope[];
}

/** The pre-index algorithm: rebuild the maps, dedupe, sort, derive from scratch. */
function referenceApply(ref: Reference, sessionId: string, incoming: readonly AgentEventEnvelope[]): void {
  const byId = new Map<string, AgentEventEnvelope>();
  const idBySeq = new Map<number, string>();
  for (const envelope of ref.envelopes) {
    byId.set(envelope.id, envelope);
    idBySeq.set(envelope.seq, envelope.id);
  }
  for (const envelope of incoming) {
    if (envelope.sessionId !== sessionId) continue;
    const existingById = byId.get(envelope.id);
    if (existingById?.seq === envelope.seq) continue;
    const existingIdForSeq = idBySeq.get(envelope.seq);
    if (existingIdForSeq !== undefined && existingIdForSeq !== envelope.id) continue;
    if (existingById !== undefined) idBySeq.delete(existingById.seq);
    byId.set(envelope.id, envelope);
    idBySeq.set(envelope.seq, envelope.id);
  }
  ref.envelopes = [...byId.values()].sort((a, b) => a.seq - b.seq);
}

function referenceDerived(envelopes: readonly AgentEventEnvelope[]) {
  let runSettledSeq = 0;
  const files = new Map<string, FileWriteEntry>();
  for (const envelope of envelopes) {
    const payload = envelope.content;
    if (payload.type === "lifecycle") {
      if (SETTLED_RUN_STATUSES.includes(payload.status) && envelope.seq > runSettledSeq) runSettledSeq = envelope.seq;
    } else if (payload.type === "file_write") {
      const prior = files.get(payload.path);
      if (!prior || envelope.seq > prior.seq) {
        files.set(payload.path, {
          path: payload.path,
          size: payload.size,
          mimeType: payload.mimeType,
          deletedAt: payload.deletedAt ?? null,
          seq: envelope.seq,
        });
      }
    }
  }
  return { files: [...files.entries()].sort(), runSettledSeq };
}

/** Small deterministic PRNG so a failure reproduces from its seed. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const STATUSES: AgentSessionStatus[] = ["running", "idle", "error", "awaiting_user", "interrupted"];

function envelope(next: () => number, sessionId: string, id: string, seq: number): AgentEventEnvelope {
  const roll = next();
  const content: AgentEventEnvelope["content"] =
    roll < 0.3
      ? { type: "file_write", path: `f${Math.floor(next() * 3)}.txt`, size: seq, mimeType: "text/plain" }
      : roll < 0.5
        ? { type: "lifecycle", status: STATUSES[Math.floor(next() * STATUSES.length)] as AgentSessionStatus }
        : { type: "message", role: "assistant", text: `m${seq}` };
  return {
    id,
    sessionId,
    seq,
    role: "assistant",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-28T00:00:00.000Z",
  } as AgentEventEnvelope;
}

function snapshot() {
  const state = useChatSessionStore.getState();
  return {
    ids: state.envelopes.map((item) => `${item.id}@${item.seq}`),
    files: [...state.files.entries()].sort(),
    runSettledSeq: state.runSettledSeq,
  };
}

describe("chat session ingest parity", () => {
  for (const seed of [1, 7, 42, 1234, 99_991]) {
    it(`matches the full-rebuild reference on random batches (seed ${seed})`, () => {
      const next = random(seed);
      const refs: Record<string, Reference> = { A: { envelopes: [] }, B: { envelopes: [] } };
      const tails: Record<string, number> = { A: 0, B: 0 };
      let current = "A";
      let fresh = 0;
      useChatSessionStore.getState().setSessionId(current);

      for (let step = 0; step < 300; step += 1) {
        const roll = next();
        if (roll < 0.05) {
          // Switch chats: the other transcript comes back from the warm cache.
          current = current === "A" ? "B" : "A";
          useChatSessionStore.getState().setSessionId(current);
        } else {
          const ref = refs[current] as Reference;
          const size = 1 + Math.floor(next() * 4);
          const batch: AgentEventEnvelope[] = [];
          for (let index = 0; index < size; index += 1) {
            const kind = next();
            const known = ref.envelopes[Math.floor(next() * ref.envelopes.length)];
            if (kind < 0.6 || !known) {
              tails[current] = (tails[current] ?? 0) + 1 + Math.floor(next() * 2);
              batch.push(envelope(next, current, `e${fresh++}`, tails[current] as number));
            } else if (kind < 0.7) {
              batch.push(known); // replay of an applied envelope
            } else if (kind < 0.78) {
              tails[current] = (tails[current] ?? 0) + 1;
              batch.push(envelope(next, current, known.id, tails[current] as number)); // id moves to a new seq
            } else if (kind < 0.86) {
              batch.push(envelope(next, current, `e${fresh++}`, known.seq)); // seq collision
            } else if (kind < 0.94) {
              batch.push(envelope(next, current, `e${fresh++}`, Math.max(1, known.seq - 0.5))); // out of order
            } else {
              batch.push(envelope(next, current === "A" ? "B" : "A", `e${fresh++}`, (tails[current] ?? 0) + 1));
            }
          }
          referenceApply(ref, current, batch);
          if (batch.length === 1) useChatSessionStore.getState().appendEnvelope(batch[0] as AgentEventEnvelope);
          else useChatSessionStore.getState().appendEnvelopes(batch);
        }
        const ref = refs[current] as Reference;
        expect(snapshot()).toEqual({
          ids: ref.envelopes.map((item) => `${item.id}@${item.seq}`),
          ...referenceDerived(ref.envelopes),
        });
      }
    });
  }

  it("keeps the files map when a streamed batch writes no file", () => {
    const store = useChatSessionStore.getState();
    const next = random(3);
    store.setSessionId("A");
    store.appendEnvelope({
      ...envelope(next, "A", "w", 1),
      content: { type: "file_write", path: "a", size: 1, mimeType: "text/plain" },
    } as AgentEventEnvelope);
    const files = useChatSessionStore.getState().files;
    store.appendEnvelope({
      ...envelope(next, "A", "m", 2),
      content: { type: "message", role: "assistant", text: "hi" },
    } as AgentEventEnvelope);
    expect(useChatSessionStore.getState().files).toBe(files);
  });

  it("an older transcript array put back in the store rebuilds its lookups instead of reusing newer ones", () => {
    const store = useChatSessionStore.getState();
    const next = random(5);
    store.setSessionId("A");
    store.appendEnvelopes([envelope(next, "A", "e1", 1), envelope(next, "A", "e2", 2)]);
    const older = useChatSessionStore.getState().envelopes;
    store.appendEnvelope(envelope(next, "A", "e3", 3));
    store.replaceSessionEnvelopes("A", older);
    store.appendEnvelope(envelope(next, "A", "e3", 3));
    expect(useChatSessionStore.getState().envelopes.map((item) => item.id)).toEqual(["e1", "e2", "e3"]);
  });
});
