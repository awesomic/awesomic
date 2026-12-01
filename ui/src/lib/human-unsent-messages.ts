/**
 * The Talent task chat messages a customer sent that are not confirmed yet, kept in this browser so
 * a reload, a closed tab or a crash does not take them — and their files — with it. A message is
 * written when it is sent, rewritten with its reason when it fails, and removed once it is
 * delivered or discarded. IndexedDB, because it is the browser store that holds `File`s.
 *
 * Best effort by design: a browser that refuses storage (private mode, a full disk) still sends,
 * it just cannot hand an unsent message back after a reload, and `save` says so (false) so the chat
 * can warn before the page is left. Every call settles.
 */

const DB_NAME = "somic-human-unsent-messages";
const DB_VERSION = 1;
const STORE = "messages";

/** How long an unsent message waits for its sender to come back to the chat. */
export const UNSENT_HUMAN_MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The longest sign-out or account deletion waits for the browser to drop kept messages. */
const CLEAR_WAIT_MS = 1_000;

export interface UnsentHumanMessage {
  /** The send's idempotency key: a resend after the reload cannot post the message twice. */
  key: string;
  userId: string;
  taskId: string;
  text: string;
  replyToId: string | null;
  files: File[];
  /** Why it did not go out; null when nothing explained it. */
  reason: string | null;
  savedAt: number;
}

let opening: Promise<IDBDatabase | null> | null = null;

function database(): Promise<IDBDatabase | null> {
  if (opening) return opening;
  opening = new Promise<IDBDatabase | null>((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    try {
      const open = indexedDB.open(DB_NAME, DB_VERSION);
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains(STORE)) open.result.createObjectStore(STORE, { keyPath: "key" });
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => resolve(null);
      open.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  }).then((db) => {
    // Not cached when it failed, so the next call tries again.
    if (!db) opening = null;
    return db;
  });
  return opening;
}

/**
 * Runs one request in its own transaction and reports whether it committed, with the request's
 * result. A full disk or a refused write aborts the transaction: that is `ok: false`, not a throw.
 */
async function run<T>(
  mode: IDBTransactionMode,
  call: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<{ ok: boolean; result: T | null }> {
  const db = await database();
  if (!db) return { ok: false, result: null };
  return new Promise((resolve) => {
    try {
      const transaction = db.transaction(STORE, mode);
      const request = call(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve({ ok: true, result: request.result ?? null });
      transaction.onerror = () => resolve({ ok: false, result: null });
      transaction.onabort = () => resolve({ ok: false, result: null });
    } catch {
      resolve({ ok: false, result: null });
    }
  });
}

/** True once the message is on disk in this browser. */
export async function saveUnsentHumanMessage(message: UnsentHumanMessage): Promise<boolean> {
  return (await run("readwrite", (store) => store.put(message))).ok;
}

export async function forgetUnsentHumanMessage(key: string): Promise<void> {
  await run("readwrite", (store) => store.delete(key));
}

/**
 * Of every kept row, this person's in this task (oldest first) and the ones past their wait. Pure,
 * so the privacy rule — nobody reads another account's or another task's messages — is tested
 * without a browser.
 */
export function selectUnsentHumanMessages(
  rows: readonly UnsentHumanMessage[],
  userId: string,
  taskId: string,
  now: number,
): { mine: UnsentHumanMessage[]; expired: UnsentHumanMessage[] } {
  const fresh = (row: UnsentHumanMessage) => now - row.savedAt <= UNSENT_HUMAN_MESSAGE_TTL_MS;
  return {
    mine: rows
      .filter((row) => row.userId === userId && row.taskId === taskId && fresh(row))
      .sort((left, right) => left.savedAt - right.savedAt),
    expired: rows.filter((row) => !fresh(row)),
  };
}

/**
 * This person's unsent messages in this task, oldest first. Messages past their wait are removed
 * here, whoever they belong to, so a chat nobody reopens does not keep its files forever.
 */
export async function readUnsentHumanMessages(
  userId: string,
  taskId: string,
  now: number = Date.now(),
): Promise<UnsentHumanMessage[]> {
  const rows = ((await run("readonly", (store) => store.getAll())).result ?? []) as UnsentHumanMessage[];
  const { mine, expired } = selectUnsentHumanMessages(rows, userId, taskId, now);
  for (const row of expired) void forgetUnsentHumanMessage(row.key);
  return mine;
}

/**
 * Signing out, or deleting the account, leaves nothing behind for the next person on this
 * browser. Bounded: a storage that never answers must not keep the person from leaving.
 */
export async function clearUnsentHumanMessages(waitMs: number = CLEAR_WAIT_MS): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    run("readwrite", (store) => store.clear()),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, waitMs);
    }),
  ]);
  clearTimeout(timer);
}

/** The unsent messages of one person in one task, as the chat's send queue keeps them. */
export interface HumanUnsentStore {
  read(): Promise<UnsentHumanMessage[]>;
  /** False when the message could not be kept: the chat then warns before the page is left. */
  save(
    message: Pick<UnsentHumanMessage, "key" | "text" | "replyToId" | "files" | "reason" | "savedAt">,
  ): Promise<boolean>;
  forget(key: string): void;
}

/**
 * `signedIn` answers whether this person still holds the session at the moment of a write: a send
 * that fails in a tab after the person signed out in another must not write their files back.
 */
export function humanUnsentStore(userId: string, taskId: string, signedIn: () => boolean): HumanUnsentStore {
  return {
    read: () => readUnsentHumanMessages(userId, taskId),
    save: async (message) => (signedIn() ? saveUnsentHumanMessage({ ...message, userId, taskId }) : false),
    forget: (key) => void forgetUnsentHumanMessage(key),
  };
}
