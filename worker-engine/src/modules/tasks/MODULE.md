# tasks

## Purpose

The task use cases Admin → Operations needs (epic #4485). Only the queries they need live here;
the rest of the `tasks` SQL stays in `api/task-db.ts`, `projects/`, `chat/` and `tasks/`.

- Reads (#4490): `searchTasksPage` (exact id or partial title; kind, project, team and lifecycle
  filters, active unless asked; last updated first by default or by an allowlisted sort (`updated`,
  `created`, `title`, `cost`, `turns`, `failures`, either way), 50 per page, keyset on the boundary row's sort value then
  the id, carried in the opaque cursor (a row changed between two pages cannot move it); each row's
  lifetime cost and turns (summed from `agent_sessions` and `usage_records`) and failed runs (its
  sessions' durable `error` events, not the retry counter a success resets) for the page's rows only;
  cost/turns/failures sort only over a narrowed list; an optional `lens` (stuck, failing,
  waiting_client, human_no_talent, high_cost) as one more filter; the filters' total) and `readTaskMetrics`
  (the Tasks page's cards and each lens's count: `countTasks` with the lens as the filter, so they match the list) and `readTaskDetail` (kind, project and team, creator, assignee and talent,
  parent Human task or the chats started for it, the execution state, and the Marketplace link
  with its own id and status; unknown facts listed in `unavailable`).
- Writes (#4492): `markTaskArchived` / `markTaskRestored` are the **one writer** of the archive
  stamp for the chat page (`api/routes/task-archive.ts`), the agent's `archive_chats`
  (`archiveProjectChats`) and Operations (`archiveTask`, `restoreTask`). `renameTask` writes as a
  person's PATCH /tasks/:id does (`title_locked`, work item synced); that PATCH keeps its own
  combined title-and-status UPDATE in `api/task-db.ts`. Previewed actions pass `expected` (title
  and archived), checked under the row lock with every blocker: running work refuses an archive
  (never a silent stop), a Human task's title belongs to Marketplace. Only `archived_at` and the
  title change: transcript, child chats, work item links and `marketplace_tasks` stay.

Operations sees the legacy task kinds only (`legacyTaskKindSql`): agent chats and Human tasks
(`tasks.source = 'human'`, a synced Marketplace task). DMs, group chats and threads stay with
their members, as the product's legacy route guard keeps them from administrators. The execution
state (`tasks.status` plus the current session's activity, `projects/chat-activity.ts`) and the
Marketplace status (`marketplace_tasks.status_title`) are never merged into one field.
Import this module only through `index.ts`.

## Tables

Writes `tasks.archived_at`, `tasks.title` and `title_locked` (and the work item via
`syncLegacyTaskWorkItem`); reads `tasks`, `projects`, `teams`, `users`, `marketplace_tasks`, `agent_sessions`,
`agent_messages`, `project_chat_held_posts`. `infra/task-repository.ts` is the module's only SQL.
The unfiltered list ordered by creation reads `idx_tasks_created`; ordered by update (the default) it
reads every task row once, like its total (no global `updated_at` index); a partial title with neither a project nor a team
filter has no index to narrow it: no index serves `title ILIKE '%…%'` (not added).

## Events

None.
