interface DuplicatedChat {
  id: string;
}

interface DuplicateChatTab {
  close(): void;
  location: Pick<Location, "replace">;
}

interface DuplicateAndOpenChatOptions {
  duplicateTask(): Promise<DuplicatedChat | null>;
  navigate(href: string): void;
  /** Opens a non-empty page synchronously, so browsers retain the user gesture. */
  openTab?(href: string, target: string): DuplicateChatTab | null;
  currentHref?: string;
}

function openTab(href: string, target: string): DuplicateChatTab | null {
  return window.open(href, target);
}

/**
 * Duplicates the active chat while opening the current chat in a new tab first.
 * The final navigation uses replace(), so the transient source chat is neither
 * blank nor left in the duplicate tab's history.
 */
export async function duplicateAndOpenChat({
  duplicateTask,
  navigate,
  openTab: open = openTab,
  currentHref = window.location.href,
}: DuplicateAndOpenChatOptions): Promise<void> {
  const tab = open(currentHref, "_blank");

  try {
    const task = await duplicateTask();
    if (!task) {
      tab?.close();
      return;
    }

    const href = `/tasks/${task.id}`;
    if (tab) tab.location.replace(href);
    else navigate(href);
  } catch (error) {
    tab?.close();
    throw error;
  }
}
