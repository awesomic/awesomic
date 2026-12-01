import { describe, expect, test } from "bun:test";
import { ApiError } from "@/api/client";
import {
  humanCreateSettledByError,
  matchUnresolvedHumanCreate,
  type UnresolvedHumanCreate,
  UnresolvedHumanCreates,
} from "../use-unresolved-human-create";

const pending: UnresolvedHumanCreate = {
  projectId: "project-1",
  preferredTalentId: null,
  workItemId: null,
  idempotencyKey: "key-1",
  taskTypeId: "6",
  created: false,
  uncertain: false,
};

const targetA = { projectId: "project-1", preferredTalentId: null, workItemId: null };
const targetB = { projectId: "project-2", preferredTalentId: "66157", workItemId: null };
const lostResponse = new TypeError("Failed to fetch");

// A create whose response was lost may have committed (#4990): its key and type outlive the attempt.
describe("matchUnresolvedHumanCreate", () => {
  test("the same project, talent and work item reuse the unresolved create, whatever else changed", () => {
    expect(matchUnresolvedHumanCreate(pending, targetA)).toBe(pending);
  });

  test("another project, talent or work item is another create", () => {
    expect(matchUnresolvedHumanCreate(pending, { ...targetA, projectId: "project-2" })).toBeNull();
    expect(matchUnresolvedHumanCreate(pending, { ...targetA, preferredTalentId: "66157" })).toBeNull();
    expect(matchUnresolvedHumanCreate(pending, { ...targetA, workItemId: "wi-1" })).toBeNull();
    expect(matchUnresolvedHumanCreate(null, targetA)).toBeNull();
  });
});

describe("humanCreateSettledByError", () => {
  test("a definite refusal of a first attempt that made no brief settles it", () => {
    expect(humanCreateSettledByError(pending, new ApiError({ status: 422 }))).toBe(true);
  });

  test("a lost response, a server fault, a brief that exists, or a refused replay keeps it unresolved", () => {
    expect(humanCreateSettledByError(pending, lostResponse)).toBe(false);
    expect(humanCreateSettledByError(pending, new ApiError({ status: 503 }))).toBe(false);
    expect(humanCreateSettledByError({ ...pending, created: true }, new ApiError({ status: 422 }))).toBe(false);
    expect(humanCreateSettledByError({ ...pending, uncertain: true }, new ApiError({ status: 403 }))).toBe(false);
  });
});

describe("UnresolvedHumanCreates", () => {
  test("a first attempt refused outright frees the target for a fresh key and type", () => {
    const creates = new UnresolvedHumanCreates();
    const first = creates.bind({ ...targetA, idempotencyKey: "key-1", taskTypeId: "6" });
    creates.settle(first, new ApiError({ status: 422 }));
    expect(creates.match(targetA)).toBeNull();
    expect(creates.bind({ ...targetA, idempotencyKey: "key-2", taskTypeId: "7" }).idempotencyKey).toBe("key-2");
  });

  test("lost success, then a 403 replay, then access restored: the retry replays the first key and type", () => {
    const creates = new UnresolvedHumanCreates();
    const first = creates.bind({ ...targetA, idempotencyKey: "key-1", taskTypeId: "6" });
    // The create committed but its response never arrived.
    creates.settle(first, lostResponse);
    // The replay is refused while access is briefly gone: it says nothing about the first attempt.
    const replay = creates.bind({ ...targetA, idempotencyKey: "key-2", taskTypeId: "7" });
    expect(replay).toBe(first);
    creates.settle(replay, new ApiError({ status: 403 }));
    // Access is back: the retry must replay key-1 (the worker returns the existing brief), never key-2.
    const retry = creates.bind({ ...targetA, idempotencyKey: "key-3", taskTypeId: "8" });
    expect(retry.idempotencyKey).toBe("key-1");
    expect(retry.taskTypeId).toBe("6");
    creates.settle(retry);
    expect(creates.match(targetA)).toBeNull();
  });

  test("A uncertain, then B uncertain, then retry A: A keeps its own key and type", () => {
    const creates = new UnresolvedHumanCreates();
    const a = creates.bind({ ...targetA, idempotencyKey: "key-a", taskTypeId: "6" });
    creates.settle(a, lostResponse);
    const b = creates.bind({ ...targetB, idempotencyKey: "key-b", taskTypeId: "9" });
    creates.settle(b, new ApiError({ status: 503 }));
    const retryA = creates.bind({ ...targetA, idempotencyKey: "key-new", taskTypeId: "7" });
    expect(retryA.idempotencyKey).toBe("key-a");
    expect(retryA.taskTypeId).toBe("6");
    expect(creates.match(targetB)?.idempotencyKey).toBe("key-b");
    // Settling A leaves B unresolved.
    creates.settle(retryA);
    expect(creates.match(targetA)).toBeNull();
    expect(creates.match(targetB)).toBe(b);
  });

  test("the same project and talent from another work item is its own create", () => {
    const creates = new UnresolvedHumanCreates();
    const plain = creates.bind({ ...targetA, idempotencyKey: "key-plain", taskTypeId: "6" });
    creates.settle(plain, lostResponse);
    const fromItem = creates.bind({ ...targetA, workItemId: "wi-1", idempotencyKey: "key-item", taskTypeId: "6" });
    expect(fromItem.idempotencyKey).toBe("key-item");
    expect(creates.match(targetA)).toBe(plain);
  });
});
