// Not in the open-source edition. Private source: same path.
// The open-source edition records and sends no ad conversions.

/** Each platform's sender; always null here (no platform configured). */
export type AdConversionSenders = Readonly<Record<"linkedin", null>>;

export async function recordAccountCreatedConversions(
  _client: unknown,
  _req: Request,
  _userId: string,
  _senders: AdConversionSenders,
): Promise<void> {}

export async function sendAccountCreatedConversions(
  _pool: unknown,
  _userId: string,
  _senders: AdConversionSenders,
): Promise<void> {}
