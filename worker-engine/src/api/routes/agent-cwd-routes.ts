/**
 * Request router for a session's files: GET/PATCH .../file-shares/<rel>,
 * GET .../download/<rel>, GET .../files (list), and GET/PUT .../files/<rel>.
 * Every decision about access lives in the agent-cwd handler; this only maps
 * the path and method to it.
 */

import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  type createAgentCwdHandler,
  parseAgentCwdDownloadPath,
  parseAgentCwdPath,
  parseAgentFileSharePath,
} from "./agent-cwd.ts";

export async function routeAgentCwdRequest(
  agentCwd: ReturnType<typeof createAgentCwdHandler>,
  req: Request,
  ctx: AuthContext,
): Promise<Response> {
  const url = new URL(req.url);
  const shareParsed = parseAgentFileSharePath(url.pathname);
  if (shareParsed) {
    if (req.method === "GET") return agentCwd.getShare(req, shareParsed.sessionId, shareParsed.relPath, ctx);
    if (req.method === "PATCH") {
      return agentCwd.updateShare(req, shareParsed.sessionId, shareParsed.relPath, ctx);
    }
    return new Response(JSON.stringify({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }
  const downloadParsed = parseAgentCwdDownloadPath(url.pathname);
  if (downloadParsed) {
    if (req.method === "GET") {
      return agentCwd.download(req, downloadParsed.sessionId, downloadParsed.relPath, ctx);
    }
    return new Response(JSON.stringify({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }), {
      status: 405,
      headers: { "Content-Type": "application/json" },
    });
  }
  const parsed = parseAgentCwdPath(url.pathname);
  if (!parsed) {
    return new Response(JSON.stringify({ error: "Not Found", code: "NOT_FOUND" }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (parsed.relPath === null) {
    // GET /agent/sessions/:id/files — list
    return agentCwd.list(req, parsed.sessionId, ctx);
  }
  if (req.method === "GET") return agentCwd.read(req, parsed.sessionId, parsed.relPath, ctx);
  if (req.method === "PUT") return agentCwd.write(req, parsed.sessionId, parsed.relPath, ctx);
  return new Response(JSON.stringify({ error: "Method Not Allowed", code: "METHOD_NOT_ALLOWED" }), {
    status: 405,
    headers: { "Content-Type": "application/json" },
  });
}
