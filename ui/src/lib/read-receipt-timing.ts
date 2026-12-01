/** Visible-tab poll cadence used to refresh task activity and read receipts. */
export const READ_RECEIPT_POLL_INTERVAL_MS = 15_000;

export interface ReadReceiptHeartbeatStamp {
  activityAt: string;
  sentAtMs: number;
}

export function createTaskReadReceiptBody(activityAt: string): { activity_at: string } {
  return { activity_at: activityAt };
}

/** New activity is sent immediately; unchanged activity is a visible-tab heartbeat. */
export function shouldSendReadReceipt(
  previous: ReadReceiptHeartbeatStamp | undefined,
  activityAt: string,
  nowMs: number,
): boolean {
  if (!previous) return true;
  if (Date.parse(activityAt) > Date.parse(previous.activityAt)) return true;
  return nowMs - previous.sentAtMs >= READ_RECEIPT_POLL_INTERVAL_MS;
}
