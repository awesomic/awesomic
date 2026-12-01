export function resolvePromptDraftFromUrl(urlPrompt: string | null, storedDraft: string): string {
  const prompt = urlPrompt?.trim();
  return prompt ? prompt : storedDraft;
}
