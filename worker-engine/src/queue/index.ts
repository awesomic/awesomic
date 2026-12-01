/**
 * Queue module public API.
 * Exports the v2 queue manager for use by other modules.
 */

export type { QueueManager } from "./queue-manager.ts";
export { createQueueManager } from "./queue-manager.ts";
export type { JobPriority, QueueConfig, QueueJob, QueueStats } from "./types.ts";
