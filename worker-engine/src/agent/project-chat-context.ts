/**
 * The one line a turn carries about the project's other chats. The chats
 * themselves are reached on demand through the `project_chats` tools; this only
 * says how many there are, so the agent knows to look. No titles, previews or
 * links: those change every turn and would leak into URL extraction.
 */
export function buildProjectChatsPointer(otherChatCount: number): string {
  const count = Math.max(0, Math.trunc(otherChatCount));
  if (count === 0) {
    return "This project has no other chats yet. Use the project_chats tools if the user asks you to start a new chat.";
  }
  const chats = count === 1 ? "1 other chat" : `${count} other chats`;
  return `This project has ${chats}. Use the project_chats tools to list, read, post into or archive them, or to create a new chat, when the user's request involves them.`;
}
