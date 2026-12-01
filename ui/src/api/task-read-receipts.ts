import { createTaskReadReceiptBody } from "../lib/read-receipt-timing";
import { request } from "./client";

/** Best-effort server receipt; local read state remains available offline. */
export async function markTaskReadReceipt(taskId: string, activityAt: string): Promise<void> {
  await request(`/tasks/${encodeURIComponent(taskId)}/read`, {
    method: "POST",
    body: createTaskReadReceiptBody(activityAt),
    retry: false,
  });
}

/**
 * One request for a whole "mark all read" tap. Per-chat POSTs would exhaust the
 * per-user receipt budget on a single tap and leave the overflow rejected.
 */
export async function markTaskReadReceipts(
  entries: ReadonlyArray<{ taskId: string; activityAt: string }>,
): Promise<void> {
  if (entries.length === 0) return;
  await request("/tasks/read-receipts", {
    method: "POST",
    body: { receipts: entries.map(({ taskId, activityAt }) => ({ task_id: taskId, activity_at: activityAt })) },
    retry: false,
  });
}

/** Drops the server receipt so the chat reads as unread on every device. */
export async function clearTaskReadReceipt(taskId: string): Promise<void> {
  await request(`/tasks/${encodeURIComponent(taskId)}/read`, { method: "DELETE", retry: false });
}
