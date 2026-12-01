import { usePeopleRecents } from "@/components/project/people-recents";
import { peopleChatsListed } from "./recents-model";

interface RecentsListStateInput {
  /** Chats' Recents with no creator filter: the people chats join the list. */
  showPeople: boolean;
  search: string;
  unreadOnly: boolean;
  /** The chats the Needs you block above the list already draws. */
  hiddenIds: ReadonlySet<string>;
  tasks: {
    /** Rows on the page after local hiding. */
    count: number;
    loading: boolean;
    loadingMore: boolean;
    hasMore: boolean;
    error: unknown;
    retry: () => void;
  };
}

export interface RecentsFeedState {
  tasksLoading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  taskCount: number;
  taskFailed: boolean;
  peopleListed: boolean;
  peopleLoading: boolean;
  peopleFailed: boolean;
}

/**
 * How the Recents page reads its two feeds, agent chats and people chats, as one list. Each feed loads and
 * fails on its own: a failed read is a failure with Retry, never "nothing here", and rows that did load stay
 * listed beside the retry notice.
 */
export function deriveRecentsListState(feeds: RecentsFeedState) {
  const failed = feeds.taskFailed || feeds.peopleFailed;
  // Never a final "nothing here" while older pages are still reachable: rows hidden on this device (an
  // archive in flight) can empty a page the server filled, and the next page may still hold rows to show.
  const loading = feeds.tasksLoading || feeds.peopleLoading;
  const drained = !loading && !feeds.loadingMore && feeds.taskCount === 0 && !feeds.hasMore;
  const listFailed = drained && failed && !feeds.peopleListed;
  const empty = drained && !failed && !feeds.peopleListed;
  // Loaded people chats are rows to show: they stay listed beside Load more instead of hiding behind the search for older agent chats.
  const moreToSearch = !loading && feeds.taskCount === 0 && feeds.hasMore && !feeds.peopleListed;
  return {
    loading,
    listFailed,
    empty,
    moreToSearch,
    // Rows that loaded show at once: a feed still in flight holds the list back only while there is nothing yet to show.
    listReady:
      !empty &&
      !listFailed &&
      !moreToSearch &&
      (feeds.peopleListed || (!feeds.tasksLoading && !(feeds.taskCount === 0 && feeds.peopleLoading))),
    showPageErrorNotice: failed && (feeds.taskCount > 0 || feeds.peopleListed),
  };
}

export function useRecentsListState({ showPeople, search, unreadOnly, hiddenIds, tasks }: RecentsListStateInput) {
  const people = usePeopleRecents();
  // A Chats history entry kept after chat_v1 went off has no people feed to wait for.
  const peopleOn = showPeople && people.enabled;
  const peopleFailed = peopleOn && people.error;
  const peopleListed = peopleChatsListed(people.rows, { show: peopleOn, search, unreadOnly, hiddenIds });
  const taskFailed = tasks.error !== null;
  const derived = deriveRecentsListState({
    tasksLoading: tasks.loading,
    loadingMore: tasks.loadingMore,
    hasMore: tasks.hasMore,
    taskCount: tasks.count,
    taskFailed,
    peopleListed,
    peopleLoading: peopleOn && !people.loaded && !people.error,
    peopleFailed,
  });
  const retryTasks = tasks.retry;
  const refreshPeople = people.refresh;
  return {
    ...derived,
    peopleListed,
    retry: () => {
      if (taskFailed) retryTasks();
      if (peopleFailed) refreshPeople();
    },
  };
}
