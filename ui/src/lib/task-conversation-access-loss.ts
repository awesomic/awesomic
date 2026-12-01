export type TaskConversationAccessLossHandler = (error: unknown) => boolean;

export function reportTaskConversationAccessLoss(
  error: unknown,
  handler: TaskConversationAccessLossHandler | undefined,
): boolean {
  return handler?.(error) ?? false;
}

export async function runTaskConversationMutation<T>(
  mutation: () => Promise<T>,
  handler: TaskConversationAccessLossHandler | undefined,
): Promise<T> {
  try {
    return await mutation();
  } catch (error) {
    reportTaskConversationAccessLoss(error, handler);
    throw error;
  }
}
