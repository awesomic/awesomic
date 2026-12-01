import { describe, expect, it } from "bun:test";
import {
  assignedTaskHeadline,
  assignedTaskHeadlineParts,
  assignedTaskIsDone,
  assignedTaskMessageHint,
  assignedTaskMessagePlaceholder,
  assignedTaskRowLead,
  canChangeAssignedTaskStatus,
  isAssignedTask,
  resolveAssignedComposerMode,
  resolveAssignedTaskPeople,
} from "../assigned-task";

const daria = { id: "u-daria", name: "Daria Kim", avatarUrl: "https://a/daria.png", jobTitle: "Brand designer" };
const olivia = { id: "u-olivia", name: "Olivia Park", avatarUrl: "https://a/olivia.png" };
const listRow = { assignee: daria, createdBy: olivia.id, creatorName: "Olivia Park" };
const detail = { assignedTo: daria.id, assignee: daria, createdByUser: olivia, createdBy: olivia.id };

describe("isAssignedTask", () => {
  it("is true for an assignee or a bare assigned_to (a departed assignee)", () => {
    expect(isAssignedTask(listRow)).toBe(true);
    expect(isAssignedTask({ assignedTo: "u-gone", assignee: null })).toBe(true);
  });
  it("is false for an agent task and a missing row", () => {
    expect(isAssignedTask({ createdBy: olivia.id })).toBe(false);
    expect(isAssignedTask(null)).toBe(false);
  });
});

describe("resolveAssignedTaskPeople", () => {
  it("returns null for an agent-only task", () => {
    expect(resolveAssignedTaskPeople([{ createdBy: olivia.id }, null], olivia.id)).toBeNull();
  });

  it("addresses the creator when the viewer is the assignee", () => {
    const people = resolveAssignedTaskPeople([detail], daria.id);
    expect(people?.viewerRole).toBe("assignee");
    expect(people?.counterpart).toEqual(olivia);
  });

  it("addresses the assignee when the viewer is the creator", () => {
    const people = resolveAssignedTaskPeople([detail], olivia.id);
    expect(people?.viewerRole).toBe("creator");
    expect(people?.counterpart).toEqual(daria);
  });

  it("addresses no one person for an observer or a self-assigned task", () => {
    expect(resolveAssignedTaskPeople([detail], "u-maya")?.counterpart).toBeNull();
    const self = resolveAssignedTaskPeople([{ assignee: olivia, createdByUser: olivia }], olivia.id);
    expect(self?.viewerRole).toBe("both");
    expect(self?.counterpart).toBeNull();
  });

  it("builds the creator from a list row's id and name when the row has no creator object", () => {
    const people = resolveAssignedTaskPeople([listRow], daria.id);
    expect(people?.creator).toEqual({ id: olivia.id, name: "Olivia Park", avatarUrl: null });
  });

  it("prefers the first source that knows a field, so the list row and the detail combine", () => {
    const people = resolveAssignedTaskPeople(
      [{ ...listRow, assignee: { ...daria, jobTitle: undefined } }, detail],
      daria.id,
    );
    expect(people?.creator).toEqual(olivia);
  });

  it("keeps a departed assignee's task a person's task with no assignee", () => {
    const people = resolveAssignedTaskPeople(
      [{ assignedTo: "u-gone", createdBy: olivia.id, creatorName: "Olivia" }],
      olivia.id,
    );
    expect(people?.assignee).toBeNull();
    expect(people?.viewerRole).toBe("creator");
  });
});

describe("headlines", () => {
  it("names the viewer 'you'", () => {
    const asAssignee = resolveAssignedTaskPeople([detail], daria.id);
    const asCreator = resolveAssignedTaskPeople([detail], olivia.id);
    const asObserver = resolveAssignedTaskPeople([detail], "u-maya");
    if (!asAssignee || !asCreator || !asObserver) throw new Error("expected people");
    expect(assignedTaskHeadline(asAssignee, daria.id)).toBe("Assigned to you · from Olivia Park");
    expect(assignedTaskHeadline(asCreator, olivia.id)).toBe("Assigned to Daria Kim · from you");
    expect(assignedTaskHeadline(asObserver, "u-maya")).toBe("Assigned to Daria Kim · from Olivia Park");
    expect(assignedTaskHeadlineParts(asAssignee, daria.id, true)).toEqual({ to: "you", from: "Olivia" });
    expect(assignedTaskHeadlineParts(asCreator, olivia.id, true)).toEqual({ to: "Daria", from: "you" });
  });

  it("says a self-assigned task is yours once", () => {
    const self = resolveAssignedTaskPeople([{ assignee: olivia, createdByUser: olivia }], olivia.id);
    if (!self) throw new Error("expected people");
    expect(assignedTaskHeadline(self, olivia.id)).toBe("Assigned to you");
    expect(assignedTaskHeadlineParts(self, olivia.id, true)).toEqual({ to: "you", from: null });
  });
});

describe("assignedTaskMessagePlaceholder", () => {
  it("invites the other person by first name, the team in a group, and a note on a self-assigned task", () => {
    const asAssignee = resolveAssignedTaskPeople([detail], daria.id);
    const asObserver = resolveAssignedTaskPeople([detail], "u-maya");
    const self = resolveAssignedTaskPeople([{ assignee: olivia, createdByUser: olivia }], olivia.id);
    if (!asAssignee || !asObserver || !self) throw new Error("expected people");
    expect(assignedTaskMessagePlaceholder(asAssignee)).toBe("Message Olivia…");
    expect(assignedTaskMessagePlaceholder(asObserver)).toBe("Message the team…");
    expect(assignedTaskMessagePlaceholder(self)).toBe("Add a note…");
    expect(assignedTaskMessageHint(asAssignee)).toBe("Olivia gets notified. The agent stays out.");
    expect(assignedTaskMessageHint(asObserver)).toBe("Everyone on this task gets notified. The agent stays out.");
  });
});

describe("status", () => {
  it("is Done only for a completed task", () => {
    expect(assignedTaskIsDone("completed")).toBe(true);
    expect(assignedTaskIsDone("review")).toBe(false);
    expect(assignedTaskIsDone("running")).toBe(false);
    expect(assignedTaskIsDone(undefined)).toBe(false);
  });
  it("lets only the two people on the task move it", () => {
    const asObserver = resolveAssignedTaskPeople([detail], "u-maya");
    const asCreator = resolveAssignedTaskPeople([detail], olivia.id);
    if (!asObserver || !asCreator) throw new Error("expected people");
    expect(canChangeAssignedTaskStatus(asObserver)).toBe(false);
    expect(canChangeAssignedTaskStatus(asCreator)).toBe(true);
  });
});

describe("assignedTaskRowLead", () => {
  it("leads with the other person on the creator's and the assignee's rows", () => {
    expect(assignedTaskRowLead(listRow, olivia.id)).toEqual({
      id: daria.id,
      name: "Daria Kim",
      avatarUrl: daria.avatarUrl,
      label: "Assigned to Daria Kim",
    });
    expect(assignedTaskRowLead(listRow, daria.id)).toEqual({
      id: olivia.id,
      name: "Olivia Park",
      avatarUrl: null,
      label: "From Olivia Park",
    });
  });
  it("leads with the assignee for anyone else and on a self-assigned task", () => {
    expect(assignedTaskRowLead(listRow, "u-maya")?.name).toBe("Daria Kim");
    expect(assignedTaskRowLead({ assignee: olivia, createdBy: olivia.id }, olivia.id)?.label).toBe("Assigned to you");
  });
  it("says Unassigned once the assignee left, and is null for an agent task", () => {
    expect(assignedTaskRowLead({ assignedTo: "u-gone", createdBy: olivia.id }, olivia.id)?.label).toBe("Unassigned");
    expect(assignedTaskRowLead({ createdBy: olivia.id }, olivia.id)).toBeNull();
  });
});

describe("resolveAssignedComposerMode", () => {
  it("talks to people on an assigned task unless the agent was asked for", () => {
    expect(resolveAssignedComposerMode(true, "message")).toBe("message");
    expect(resolveAssignedComposerMode(true, "agent")).toBe("agent");
  });
  it("always talks to the agent on any other task", () => {
    expect(resolveAssignedComposerMode(false, "message")).toBe("agent");
  });
});
