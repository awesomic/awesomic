import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { HomeTask } from "@/api/home";
import { HomeTaskArchiveProvider, useHomeTaskArchive } from "../home-task-archive-context";

function card(source: HomeTask["source"], participantKind?: "talent" | "teammate"): HomeTask {
  return {
    id: "t1",
    title: "Logo",
    projectId: null,
    projectName: null,
    source,
    column: "active",
    sourceStatus: "In progress",
    attentionReason: null,
    needsYou: false,
    lastActivityAt: "2026-11-10T12:00:00.000Z",
    excerpt: "",
    unread: false,
    participants: participantKind ? [{ id: "p1", name: "Sam", avatarUrl: null, kind: participantKind }] : [],
    children: [],
  } as HomeTask;
}

function Probe({ task }: { task: HomeTask }) {
  return <span>{useHomeTaskArchive(task) ? "archivable" : "not-archivable"}</span>;
}

const render = (task: HomeTask) =>
  renderToString(
    <HomeTaskArchiveProvider archive={() => {}}>
      <Probe task={task} />
    </HomeTaskArchiveProvider>,
  );

describe("useHomeTaskArchive", () => {
  test("every person's card can be archived: talent, match pending, teammate, a work-item card", () => {
    expect(render(card("human", "talent"))).toContain(">archivable<");
    expect(render(card("human"))).toContain(">archivable<");
    expect(render(card("human", "teammate"))).toContain(">archivable<");
    expect(render({ ...card("human", "talent"), chatCount: 1, primaryChatId: "t1" })).toContain(">archivable<");
  });
  test("an agent's card cannot", () => {
    expect(render(card("agent"))).toContain("not-archivable");
  });
});
