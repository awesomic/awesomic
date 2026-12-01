/** Wire `type` of the first frame on `/me/events`, sent once the bus subscription is live. `ui/src/api/chat-events.ts` waits for the same value; a parity test pins both. */
export const USER_EVENTS_READY_TYPE = "connected";
