import { describe, expect, test } from "bun:test";
import { deriveRecentsListState, type RecentsFeedState } from "./use-recents-list-state";

const settled: RecentsFeedState = {
  tasksLoading: false,
  loadingMore: false,
  hasMore: false,
  taskCount: 0,
  taskFailed: false,
  peopleListed: false,
  peopleLoading: false,
  peopleFailed: false,
};
const derive = (patch: Partial<RecentsFeedState>) => deriveRecentsListState({ ...settled, ...patch });

describe("deriveRecentsListState", () => {
  test("two settled empty feeds are an empty list", () => {
    expect(derive({})).toMatchObject({ empty: true, listFailed: false, loading: false });
  });

  test("a failed people feed is a failure with Retry, never 'No chats yet'", () => {
    expect(derive({ peopleFailed: true })).toMatchObject({ listFailed: true, empty: false });
  });

  test("a failed agent feed is a failure with Retry", () => {
    expect(derive({ taskFailed: true })).toMatchObject({ listFailed: true, empty: false });
  });

  test("a people feed still loading is not empty and not a failure", () => {
    expect(derive({ peopleLoading: true })).toMatchObject({ loading: true, empty: false, listFailed: false });
  });

  test("an agent feed still loading is not empty", () => {
    expect(derive({ tasksLoading: true })).toMatchObject({ loading: true, empty: false });
  });

  test("people chats that loaded stay listed beside the retry notice when the agent feed fails", () => {
    expect(derive({ taskFailed: true, peopleListed: true })).toMatchObject({
      listFailed: false,
      empty: false,
      showPageErrorNotice: true,
    });
  });

  test("agent chats that loaded stay listed beside the retry notice when the people feed fails", () => {
    expect(derive({ peopleFailed: true, taskCount: 3 })).toMatchObject({
      listFailed: false,
      showPageErrorNotice: true,
    });
  });

  test("stale people rows kept through a failed refresh stay listed with the notice", () => {
    expect(derive({ peopleFailed: true, peopleListed: true })).toMatchObject({
      listFailed: false,
      empty: false,
      showPageErrorNotice: true,
    });
  });

  test("no failure, no notice", () => {
    expect(derive({ taskCount: 2 }).showPageErrorNotice).toBe(false);
  });

  test("older pages still reachable are never a final empty list", () => {
    expect(derive({ hasMore: true })).toMatchObject({ empty: false, moreToSearch: true });
  });

  test("people chats stay listed when local removals empty the agent page while more pages exist", () => {
    expect(derive({ hasMore: true, peopleListed: true })).toMatchObject({
      moreToSearch: false,
      listReady: true,
      empty: false,
      listFailed: false,
    });
  });

  test("a failed older agent page keeps the listed people chats beside the retry notice", () => {
    expect(derive({ hasMore: true, peopleListed: true, taskFailed: true })).toMatchObject({
      moreToSearch: false,
      listReady: true,
      listFailed: false,
      showPageErrorNotice: true,
    });
  });

  test("agent chats that loaded show at once while the people feed is still in flight", () => {
    expect(derive({ taskCount: 3, peopleLoading: true }).listReady).toBe(true);
  });

  test("an agent-feed failure still waits for the people feed before it offers Retry or an empty list", () => {
    const state = derive({ taskFailed: true, peopleLoading: true });
    expect(state).toMatchObject({ listFailed: false, empty: false, listReady: false });
    expect(derive({ taskFailed: true })).toMatchObject({ listFailed: true, listReady: false });
  });

  test("nothing shows yet while both feeds are empty and one is loading", () => {
    expect(derive({ peopleLoading: true }).listReady).toBe(false);
    expect(derive({ tasksLoading: true, taskCount: 2 }).listReady).toBe(false);
  });

  test("people chats that loaded show at once while the agent feed is still in flight", () => {
    expect(derive({ tasksLoading: true, peopleListed: true }).listReady).toBe(true);
  });
});
