import type { Msg } from "../../api/chat-v1-types";
/** Only consecutive joins by one inviter merge; retain the first message's stable identity. */
export function mergeSystemLines(messages: readonly Msg[]): Msg[] {
  const merged: Msg[] = [];
  for (const message of messages) {
    const previous = merged.at(-1);
    if (
      previous?.source === "system" &&
      message.source === "system" &&
      previous.system?.event === "joined" &&
      message.system?.event === "joined" &&
      previous.system.invitedBy === message.system.invitedBy &&
      Date.parse(message.createdAt) - Date.parse(previous.createdAt) <= 600000
    ) {
      const ids = [...new Set([...previous.system.userIds, ...message.system.userIds])];
      const lead = previous.body.split(" joined")[0]?.split(" and ")[0] ?? "A member";
      merged[merged.length - 1] = {
        ...previous,
        body: `${lead} and ${ids.length - 1} ${ids.length === 2 ? "other" : "others"} joined${previous.body.includes(" · invited by ") ? ` · invited by ${previous.body.split(" · invited by ")[1]}` : ""}`,
        system: { ...previous.system, userIds: ids },
      };
    } else merged.push(message);
  }
  return merged;
}
