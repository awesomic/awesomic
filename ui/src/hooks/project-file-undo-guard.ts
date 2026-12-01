export async function restoreProjectFileIfCurrent<T>(input: {
  currentProjectId: () => string | null;
  receiptProjectId: string | null;
  restore: () => Promise<T>;
}): Promise<T | null> {
  if (input.currentProjectId() !== input.receiptProjectId) return null;
  return input.restore();
}
