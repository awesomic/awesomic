// worker-engine/src/sandbox/proxy/run-agent-wait-resume.ts
//
// A `run_agent` wait carries its answer on one SSE response that may stay open
// for minutes. When the network between the agent's machine and Studio breaks
// that response, an MCP client that holds an SSE event id asks to resume it
// with GET + Last-Event-ID (MCP streamable HTTP resumability). Once the tool
// names a wait (before its first progress note, which goes out at once), every
// event on its stream carries an id that names the wait itself: its JSON-RPC
// id, its agent_id, its progress token, and how many events the wait has sent.
// A GET that presents such an id becomes the same wait again, answers the
// original request, and numbers its events and progress on from there, so
// both keep increasing across resumes as MCP requires. (For a client on MCP
// 2025-11-25 the SDK also opens every stream with a priming event; it is
// written before the tool runs, so it carries an empty id, which clients skip.)
//
// A wait is idempotent: the turn keeps every sub-agent's answer for the whole
// turn (agent/run-agent/turn-host.ts), so the resumed wait starts nothing and
// bills nothing, and no worker has to store the events it sent. The id is
// caller-held data, not authority: the turn comes from the request's token,
// and the turn host answers only for its own sub-agents.

import type { EventStore } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { RunAgentWaitNamer, RunAgentWaitRef } from "@/agent/capabilities/run-agent-tool.ts";
import { RUN_AGENT_ID_MAX, RUN_AGENT_TOOL_NAME } from "@/agent/run-agent/contract.ts";

const EVENT_ID_PREFIX = "rw1";
const EVENT_ID_RE = /^rw1\.([A-Za-z0-9_-]{1,1024})\.(\d{1,9})$/;
const TOKEN_MAX = 200;
const SENT_MAX = 999_999_999;

/** A wait to resume: the wait, and how many events its stream already delivered. */
export interface RunAgentWaitResume {
  wait: RunAgentWaitRef;
  sent: number;
}

function isToken(value: unknown): value is string | number {
  return (typeof value === "string" && value.length > 0 && value.length <= TOKEN_MAX) || Number.isSafeInteger(value);
}

/** The id of the `sent`th event of `wait`'s stream. */
function waitEventId(wait: RunAgentWaitRef, sent: number): string {
  const body = Buffer.from(JSON.stringify([wait.requestId, wait.agentId, wait.progressToken])).toString("base64url");
  return `${EVENT_ID_PREFIX}.${body}.${sent}`;
}

/** The one parse of a Last-Event-ID header: the wait it names, or null for anything else. */
export function parseRunAgentWaitEventId(header: string | null): RunAgentWaitResume | null {
  const match = header ? EVENT_ID_RE.exec(header.trim()) : null;
  if (!match?.[1] || !match[2]) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(decoded) || decoded.length !== 3) return null;
  const [requestId, agentId, progressToken] = decoded;
  if (!isToken(requestId)) return null;
  if (typeof agentId !== "string" || !agentId.trim() || agentId.length > RUN_AGENT_ID_MAX) return null;
  if (progressToken !== null && !isToken(progressToken)) return null;
  return { wait: { requestId, agentId, progressToken }, sent: Number(match[2]) };
}

/**
 * The event ids of one `agents` request; `resumed` is the wait a resume GET
 * named. Until the tool names a wait, events carry no id (a start answers at
 * once, and nothing else is worth resuming); from then on every event names
 * it, counting on from what the stream already delivered. A wait whose ids
 * could not be read back (an outsized JSON-RPC id or progress token) gets
 * none, so no client ever holds an id this broker would refuse. Nothing is
 * stored: a resume waits again.
 */
export function createRunAgentWaitEventIds(resumed: RunAgentWaitResume | null = null): {
  eventStore: EventStore;
  nameWait: RunAgentWaitNamer;
} {
  let wait: RunAgentWaitRef | null = null;
  let sent = resumed?.sent ?? 0;
  return {
    eventStore: {
      async storeEvent() {
        if (!wait || sent >= SENT_MAX) return "";
        sent += 1;
        return waitEventId(wait, sent);
      },
      // A resume never reaches the SDK's replay: the broker turns it into the wait again first.
      async replayEventsAfter() {
        throw new Error("run_agent waits are resumed by waiting again, not by replay");
      },
    },
    nameWait(named) {
      if (parseRunAgentWaitEventId(waitEventId(named, SENT_MAX))) wait = named;
      return sent;
    },
  };
}

/**
 * The resumed wait as the `tools/call` it repeats: same JSON-RPC id, same
 * agent_id, same progress token, same token and protocol version.
 */
export function runAgentWaitResumeRequest(req: Request, wait: RunAgentWaitRef): Request {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  for (const name of ["authorization", "mcp-protocol-version"]) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Request(req.url, {
    method: "POST",
    headers,
    signal: req.signal,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: wait.requestId,
      method: "tools/call",
      params: {
        name: RUN_AGENT_TOOL_NAME,
        arguments: { agent_id: wait.agentId },
        ...(wait.progressToken === null ? {} : { _meta: { progressToken: wait.progressToken } }),
      },
    }),
  });
}
