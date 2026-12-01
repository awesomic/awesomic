// Shared fixtures of the My tasks card tests.
import type { HomeTask } from "@/api/home";

export const handlers = {
  onOpen: () => undefined,
  onToggleRead: () => undefined,
  onOpenPreviousWorkspace: () => undefined,
  onRefresh: () => undefined,
  move: null,
  dragging: false,
};

export function task(overrides: Partial<HomeTask>): HomeTask {
  return {
    id: "task-1",
    title: "Task",
    projectId: "project-1",
    projectName: "Brand refresh",
    source: "agent",
    column: "active",
    sourceStatus: "Running",
    attentionReason: null,
    needsYou: false,
    lastActivityAt: "2026-09-09T12:00:00.000Z",
    excerpt: "Claude agent: working on it",
    unread: false,
    participants: [{ kind: "agent", id: "claude", name: "Claude agent", avatarUrl: null, state: "running" }],
    children: [],
    hold: null,
    ...overrides,
  };
}
