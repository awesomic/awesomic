/** Reviewed exceptions to the legacy task-list filter (PR-PLAN-V1 Appendix A). */
export const LEGACY_TASK_KIND_ALLOWLIST = [
  {
    file: "awesomic-cloud/heartbeat.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "Aggregate count of the last 7 days' user messages and their senders for the daily Connect Awesomic heartbeat; it counts every chat kind that can take a message and lists no chat.",
  },
  {
    file: "billing/talent-trial-service.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id lookup of a team-scoped Marketplace task hash after requireTaskEditor authorization; it lists no chats or task metadata.",
  },
  {
    file: "billing/turn-payer-team.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id read of the team that pays for one chat's turn; it bills that turn and lists no chat, for every chat kind that can run a turn.",
  },
  {
    file: "marketplace/task-deep-link.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-hash lookup of the Human task a Marketplace task link names, only to find its project (decided by resolveProjectAccess), and by-Human-task lookup of the talent pack's Agent chat (talent_pack_chats); the chat id is returned only when authorizeTaskAccess admits the viewer.",
  },
  {
    file: "modules/talent-packs/infra/talent-pack-repository.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id reads of the project a pack's Human task stays in (its chat's), for the import, of the assigned talent's seat on one chat for the daily update, and of whether that talent already holds the grant on the pack's Human task; they list no chat and authorizeTaskAccess gates every chat read.",
  },
  {
    file: "modules/talent-packs/infra/chat-task-link.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "Transactional by-id lock and link of the one Agent chat a paid pack names; an internal mutation that lists no chat.",
  },
  {
    file: "tasks/work-item-dual-write.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "Transactional by-id legacy synchronization and deletion are internal mutations; list reads still require their canonical visibility filter.",
  },

  {
    file: "tasks/work-item-stage.ts",
    queryCount: 1,
    decision: "keep",
    reason:
      "Internal persisted-session projection updates only an existing active primary work item, including an explicitly tracked agent thread; no chat metadata is exposed.",
  },
  {
    file: "tasks/work-item-start.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id primary chat admission intentionally reads its kind to reject people chats; canonical work item edit access precedes lookup.",
  },
  {
    file: "tasks/work-items.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id chat tracking and linking intentionally support all kinds; canonical access precedes metadata and mutation.",
  },
  {
    file: "tasks/work-item-visibility.ts",
    queryCount: 0,
    decision: "n/a",
    reason:
      "Primary chat visibility intentionally spans every chat kind; canonical chat membership is required and related links never grant access.",
  },
  {
    file: "chat/visible-recipients.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id target expansion resolves candidates; one shared canonical visibility filter covers events and push recipients.",
  },
  {
    file: "chat-agent/questions.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "By-id pending questions require an active agent chat or thread after canonical membership authorization.",
  },
  {
    file: "api/routes/chat-agent-routes.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "Owning-team admission reads one chat by ID before the turn service applies canonical edit and membership authorization.",
  },
  {
    file: "chat-agent/turns.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id chat, parent and thread replay lookups support groups and threads; canonical send authorization precedes the turn.",
  },
  {
    file: "push/thread-push-recipients.ts",
    queryCount: 2,
    decision: "keep",
    reason:
      "By-id thread author and parent lookups require thread kind; final recipients require canonical visibility.",
  },
  {
    file: "chat-agent/run-summary-writer.ts",
    queryCount: 2,
    decision: "keep",
    reason: "Session-bound projection and eligibility intentionally include agent threads, not legacy lists.",
  },
  {
    file: "chat-agent/run-summary-reads.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id summary reads apply canonical chat membership checks, including parent group membership for threads.",
  },
  {
    file: "chat-agent/timeline.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id merged chat timeline must inspect kind and archived state after canonical thread membership authorization.",
  },
  {
    file: "api/middleware/legacy-task-route-guard.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "By-id kind guard must inspect all task kinds before applying thread membership authorization.",
  },
  {
    file: "account-deletion/inventory.ts",
    queryCount: 2,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "account-deletion/service.ts",
    queryCount: 8,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "admin-profiles/activity-sql.ts",
    queryCount: 3,
    decision: "keep",
    reason:
      "A person's actions count every task kind they created, agent threads included, the same rule the usage metrics read. Four sources read tasks: the created task itself (written `from: \"tasks t\"`, with no literal FROM, so this ratchet counts 3), the user's agent messages, briefs created and briefs approved, each joined to its task.",
  },
  {
    file: "admin-profiles/tabs/timeline.ts",
    queryCount: 1,
    decision: "keep",
    reason:
      "The person's agent-failure timeline joins sessions to their task for support; a failed run in an agent thread is as much a failure as one in a board chat, so every kind stays.",
  },
  {
    file: "admin-profiles/tabs/tab-badges.ts",
    queryCount: 2,
    decision: "keep",
    reason:
      "Tab badges count what the Chats and Problems tabs list: every kind the person created or is an active member of, agent threads included, so the badge matches the tab it opens.",
  },
  {
    file: "admin-profiles/tabs/access.ts",
    queryCount: 1,
    decision: "keep",
    reason:
      "Scopes the last push delivery to tasks the person created or is a member of; it lists no chat and a delivery to a thread or DM is still a delivery for the access investigation.",
  },
  {
    file: "admin-profiles/tabs/marketplace.ts",
    queryCount: 1,
    decision: "keep",
    reason:
      "By-link join of a Marketplace task to its Studio task for the person's own tasks; Marketplace tasks are Human tasks, and the admin forensic view lists the link, not a chat list.",
  },
  {
    file: "admin-profiles/tabs/problems.ts",
    queryCount: 3,
    decision: "keep",
    reason:
      "Failed and stuck runs, and the negative-feedback join, cover every kind the person ran, agent threads included: support needs every failure. The on-hold source filters legacy kinds.",
  },
  {
    file: "admin-profiles/tabs/communications.ts",
    queryCount: 1,
    decision: "keep",
    reason:
      "Scopes push deliveries to tasks the person created or belongs to; it lists no chat and a push to a thread or DM is part of the delivery history.",
  },
  {
    file: "admin-profiles/tabs/chats.ts",
    queryCount: 3,
    decision: "keep",
    reason:
      "The admin Chats tab lists every chat the person created or is in, with its kind shown, so support can open a DM, group or thread an investigation names; it is a forensic view, not the user's sidebar.",
  },
  {
    file: "admin-profiles/actions/checks.ts",
    queryCount: 2,
    decision: "keep",
    reason:
      "The stuck-run and brief checks read sessions and Human briefs of every kind the person ran; a stuck agent thread is a stuck run. The held-chat check filters legacy kinds.",
  },
  {
    file: "admin-profiles/actions/chat-actions.ts",
    queryCount: 2,
    decision: "keep",
    reason:
      "By-id reads of one task or run the admin names to unblock or stop it, scoped to the person's own task; the admin must reach a held or live run in any kind, including an agent thread.",
  },
  {
    file: "agent/agent-tool-credentials.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/artifacts-gc.ts",
    queryCount: 4,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "agent/capabilities/app-runtime-tool.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/capabilities/browser-tabs-tool.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/capabilities/schedule-tool.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/capabilities/skill-tool.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/chat-context.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/checkpoints.ts",
    queryCount: 4,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/figma-runtime.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/instant-read.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/legacy-backfill.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "agent/mcp-bindings.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/orphan-session-recovery.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "agent/provider-auth/managed-codex-route.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/question-handoff.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/runtime-manual-skill-materialization.ts",
    queryCount: 5,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/session-finalize.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/session-retry.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/session-terminal.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/session-workspace-authority.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/session.ts",
    queryCount: 5,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/skill-bindings.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/task-billing-hold.ts",
    queryCount: 2,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "agent/task-conversation-query.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/title-updater.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/turn-author-actor.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/user-profile-context.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/workspace-seed-state.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/workspace-seed.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/workspace-sync.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "agent/workspace.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/lib/agent-turn-submit.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/lib/app-runtime-session-vm.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/lib/evict-removed-member-chats.ts",
    queryCount: 4,
    decision: "n/a",
    reason: "Team/project removal handles legacy owners and group memberships; DM history is retained.",
  },
  {
    file: "api/lib/workspace-chat-attachment-projection.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/middleware/assigned-task-status-allowance.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/middleware/require-owner.ts",
    queryCount: 11,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/admin-overview-trial.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "The admin trial dashboard joins one trial cohort's own tasks to their settled turns to count the days each person ran something. It aggregates a cohort for the admin audience: it lists no chat, exposes no task metadata, and returns only counts.",
  },
  {
    file: "api/routes/admin-capacity.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/admin-comments.ts",
    queryCount: 6,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/admin-consistency.ts",
    queryCount: 4,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "api/routes/admin-error-turn-units.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/admin-errors.ts",
    queryCount: 6,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/admin-factory.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-artifact-discovery.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-checkpoint.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-comments.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-cwd.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-dev-server.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-dev-server-runtime.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-message-apps.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-message.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-question.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-session-messages.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-session-id message window joins its task only to attribute the creator after authorizeSession; thread sessions must remain reachable, so the join stays unfiltered.",
  },
  {
    file: "api/routes/agent-session-presentation-export.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/agent-task-move.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/brief-planner.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "The brief planner reads one task by id after the task routes' own view/edit gate has passed, to read its creator, team and brand, and whether the viewer is the talent brought into that chat (read-only); no chat metadata is listed.",
  },
  {
    file: "api/routes/canvas-items.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/comments-send-as-message.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/content-reports.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/export.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/files-mutation-handlers.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/files.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/guest-comments.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/mcp-oauth.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/messages.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id task link check and the Marketplace talent scope over a message's linked chat only narrow project messages; neither lists tasks.",
  },
  {
    file: "api/routes/project-events-sse.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id per-event chat lookup for a Marketplace-only talent only narrows the stream; authorizeTaskAccess decides visibility for every kind.",
  },
  {
    file: "api/routes/session-comments.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/session-project.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/task-archive.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/task-delete.ts",
    queryCount: 4,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/task-notes.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/task-notification-followers.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/task-preview-backfill.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/task-read-receipts.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/task-start.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/routes/team-usage.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "api/routes/video-studio.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "apps/app-call-log.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "apps/app-chat-access.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "export/v2-presentation-source.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "main.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization and runtime migration infrastructure; every agent-capable chat kind shares the project's runtime and canonical tree, so its latest session must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "projects/project-runtime-move.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "Project runtime migration must block on and reset thin provider sessions for every agent-capable chat kind sharing the project's runtime; it lists no chat metadata.",
  },
  {
    file: "projects/project-runtime-move-composition.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "The move wiring extracted from main.ts resolves one project's latest durable session for every agent-capable chat kind sharing the runtime before a cutover; it lists no chat metadata.",
  },
  {
    file: "marketplace/brief-seat.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "marketplace/brief-settlement.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "marketplace/handoff-service.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard. The third reads one Talent task's own title under its send's brief lock.",
  },
  {
    file: "marketplace/human-matching-first.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id read of one Talent brief's own task (source 'human', not archived) for its send at the first prompt and its Retry; no chat is listed or exposed (#4990). The second locks and reads one task's hold reason by id for its billing hold.",
  },
  {
    file: "marketplace/human-task-rename.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id rename of one Talent task whose edit rights PATCH /tasks/:id checked before calling it; it lists no chat.",
  },
  {
    file: "marketplace/integration.ts",
    queryCount: 4,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "marketplace/talent-viewer.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "A talent's own Human tasks read by their Marketplace link (#4681), by id or as the talent's bounded Home list; Human tasks only, no agent chat is listed.",
  },
  {
    file: "marketplace/link-talent-task.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id locked read of the one Talent task an admin links from Operations, checked to be source 'human' before any write; no chat is listed or exposed.",
  },
  {
    file: "marketplace/talent-access-service.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id joins from a Marketplace task link to its Human task row, only to read that task's project for the grant write and the sync; no chat is listed or exposed.",
  },
  {
    file: "marketplace/usage-metrics.ts",
    queryCount: 2,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "memory/memory-refresh-service.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "memory/memory-turn-capability.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "monitoring/presentation-usage-report.ts",
    queryCount: 2,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "monitoring/usage-store.ts",
    queryCount: 5,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "monitoring/user-usage-detail.ts",
    queryCount: 2,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "project-files/agent-project-file-sync.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "project-files/canonical-project-workspace-write.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "projects/collaboration.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "Access predicates: legacy-run creator escape (chats never have runs) and by-id chat scope checks that only narrow every kind.",
  },
  {
    file: "projects/external-talent-access.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "External-talent grant and chat scope: Marketplace Human task joins and by-id chat checks that only narrow every kind (moved from collaboration.ts).",
  },
  {
    file: "projects/project-transfer-service.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "Project transfer includes group conversations and their threads; DMs have no project.",
  },
  {
    file: "projects/transfer-turn-capability.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "Project transfer includes group conversations and their threads; DMs have no project.",
  },
  {
    file: "push/task-mention-notifier.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "Notification fan-out operates on a resolved task; threads must notify their turn author and followers.",
  },
  {
    file: "push/task-settlement-notifier.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "Notification fan-out operates on a resolved task; threads must notify their turn author and followers.",
  },
  {
    file: "queue/agent-runtime-tool-config.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "queue/agent-turn-author.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "queue/agent-worker.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "queue/legacy-follow-up-drain.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "queue/project-vm-lifecycle-lock.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "queue/settlement-sandbox-checkout.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "queue/stale-sandbox-retirement-authorization.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "queue/turn-keychain.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "queue/video-usage-recording.ts",
    queryCount: 2,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "rag/calls-store.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "runtime/runner-command-authority.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "runtime/runtime-usage-reconciler.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "runtime/vercel-app-domain-store.ts",
    queryCount: 5,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "safety-screen/safety-investigation-service.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "safety-screen/safety-investigator-tools.ts",
    queryCount: 5,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "safety-screen/safety-screen-service.ts",
    queryCount: 7,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "scheduler/start-scheduled-turn.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id read of the paying team for the one chat a scheduled fire posts into; it bills that turn and lists no chat.",
  },
  {
    file: "sandbox/project-drive-runtime.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "sandbox/proxy/app-runtime.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "sandbox/proxy/memory.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "sandbox/proxy/openrouter-image-admission.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "sandbox/proxy/runtime-session-authority.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure (the session's project, its active runtime attachment and its current turn, resolved from token-derived ids for the App Runtime and Browser brokers); thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "sandbox/proxy/sandbox-llm-usage-recorder.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "sandbox/proxy/sandbox-usage-reconciler.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "sandbox/proxy/transfer.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "sandbox/proxy/video-studio.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "sandbox/reaper.ts",
    queryCount: 1,
    decision: "keep",
    reason: "Usage, billing, deletion and recovery must include every kind, including agent threads.",
  },
  {
    file: "storage/rules/checkpoint-retention.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "tools/mcp-video-studio.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "video-studio/agent-chat-binding.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "video-studio/export-files-sync.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "workspace-rollout/workspace-project-rollout-dry-run-authority.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "workspace-rollout/workspace-project-rollout-repair.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "workspace-rollout/workspace-project-rollout-state.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id authorization or agent/runtime infrastructure; thread sessions must remain reachable. Legacy HTTP access is checked by legacy-task-route-guard.",
  },
  {
    file: "api/task-db.ts",
    queryCount: 4,
    decision: "n/a",
    reason:
      "Five by-id create replay, get, exists, update and deletion lookups retain all kinds; the separate list query must retain its legacy filter.",
  },
  {
    file: "projects/project-chats.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "Four by-id mutation and runtime lookups retain thread access; four legacy list/search lookups still require their individual filters.",
  },
  {
    file: "projects/chat-access.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id parent lookups and shared visibility implementation inspect group parents to authorize conversations; they are not board lists.",
  },
  {
    file: "chat/group-project.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "One locked by-id group row lookup authorizes connecting a project; it selects only the group_chat kind.",
  },
  {
    file: "chat/members.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "One locked by-id group row lookup authorizes membership mutations; it must inspect the requested conversation kind.",
  },
  {
    file: "chat/dm.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "One unique dm_key lookup returns an existing direct conversation; it is not a legacy task list.",
  },
  {
    file: "chat/messages.ts",
    queryCount: 6,
    decision: "n/a",
    reason:
      "By-id authorization, child-thread metadata, atomic send and the atomic pin re-check support all kinds; recipient candidates use canonical visibility, and the insert and the pin UPDATE use chatSendDenialSql.",
  },
  {
    file: "chat/sidebar-feed.ts",
    queryCount: 4,
    decision: "n/a",
    reason:
      "Four references are excepted: the parent metadata lookup; the agent threads under a group row the list already shows (kind='thread' of that group, for its providers and run state); and the two candidate lookups (chats the reader created or is assigned) that only decide where the list starts. The actual sidebar list requires chatVisibleToUserSql for its user, so a candidate never widens what is shown.",
  },
  {
    file: "push/chat-message-notifier.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id message metadata and policy lookups support DM/group/thread pushes; recipient visibility is checked separately including delayed flush.",
  },

  {
    file: "chat/message-attachments.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id attachment checks and the attachment read SQL explicitly branch on group_chat/thread/dm kinds; a DM resolves to its own private files, agent chats to none.",
  },
  {
    file: "project-files/private-chat-files.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id DM file access and DM upload target: both join only the one chat named by the file or request and require kind = 'dm' plus active membership; not a legacy task list.",
  },
  {
    file: "chat/detail.ts",
    queryCount: 2,
    decision: "n/a",
    reason:
      "By-id conversation and parent metadata are read only after loadChatForPerson authorization; this is not a legacy task list.",
  },
  {
    file: "api/routes/chat-core-routes.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "By-id chat mutation helpers resolve the authorized conversation; sidebar lists keep their separate visibility helper.",
  },
  {
    file: "inbox/needs-you-sql.ts",
    queryCount: 5,
    decision: "n/a",
    reason:
      "Candidate assignment/question/created-agent/followed and parent lookups support every kind; the visible CTE applies canonical chatVisibleToUserSql before rows or counts.",
  },
  {
    file: "push/chat-push-level.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "By-id root preference lookups include DM/group/thread and inherit parent policy. Callers enforce recipient visibility; this is never a recipient list.",
  },
  {
    file: "api/routes/user-profiles.ts",
    queryCount: 1,
    decision: "n/a",
    reason: "Output-token usage totals include paid thread sessions; the legacy activity list retains its kind filter.",
  },
  {
    file: "billing/agent-trial.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "The ended trial's card counts the tasks the person created while the trial ran, for the card's own copy. It is a count over the person's own rows, not a task list: it returns no chat and no task metadata.",
  },
  {
    file: "email/lifecycle/journeys/never-prompted.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "The never-prompted emails ask whether a person ever wrote a prompt in a task they follow or created, of any kind. All three are existence checks over the person's own rows, not a task list: they return no chat and no task metadata.",
  },
  {
    file: "email/lifecycle/journeys/human-request.ts",
    queryCount: 3,
    decision: "n/a",
    reason:
      "The human-request emails read only human (designer) tasks on billing hold, by `source = 'human'`, and mail each one's title to the person who created it. They list no chat and show no one else's task.",
  },
  {
    file: "modules/planner/infra/planner-metrics-repository.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "The Admin planner metrics join each planner decision to its own task by id, only to read that task's `created_at` as the first message's time. They return counts, medians and spend, not a task list: no chat and no task metadata, and a kind filter could silently drop decisions from the totals.",
  },
  {
    file: "queue/sandbox-compute-billing.ts",
    queryCount: 1,
    decision: "n/a",
    reason:
      "Cloud runner compute billing selects the latest session for one project and must attribute every chat kind that can consume that shared project VM.",
  },
] as const;
