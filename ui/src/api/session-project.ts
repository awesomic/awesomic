import * as v from "valibot";
import { request } from "./client";

const SessionProjectResponseSchema = v.object({
  projectId: v.nullable(v.string()),
  projectName: v.nullable(v.string()),
});

export interface SessionProject {
  id: string;
  name: string;
}

export async function fetchSessionProject(sessionId: string): Promise<SessionProject | null> {
  const res = await request<unknown>(`/agent/sessions/${encodeURIComponent(sessionId)}/project`);
  const parsed = v.safeParse(SessionProjectResponseSchema, res);
  if (!parsed.success) {
    throw new Error(`session project schema mismatch: ${parsed.issues.map((issue) => issue.message).join("; ")}`);
  }
  const { projectId, projectName } = parsed.output;
  return projectId && projectName ? { id: projectId, name: projectName } : null;
}
