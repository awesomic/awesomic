// Not in the open-source edition. Private source: same path.
// No person's (Talent) task exists in this edition: every archive plan is "a plain Studio chat",
// so core archives the chat itself and never reaches the Marketplace half.

/** The fields core callers read. */
export interface OperatorHumanArchivePlan {
  chatId: string;
  workItemProjectId: string | null;
}

export function createOperatorHumanArchive(_seatProvider: ((seat: string) => unknown) | null) {
  return {
    async plan(_db: unknown, _chatId: string): Promise<OperatorHumanArchivePlan | null> {
      return null;
    },
    blocker(_plan: OperatorHumanArchivePlan): string | null {
      return null;
    },
    async apply(
      _db: unknown,
      _actorUserId: string,
      _plan: OperatorHumanArchivePlan,
      _archived: boolean,
    ): Promise<void> {},
  };
}

export type OperatorHumanArchive = ReturnType<typeof createOperatorHumanArchive>;
