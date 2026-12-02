const WORKER_PREFIX = "worker-engine/";
const ITS_FILES_TEST_ROOT = "scripts/__tests__/its-files";
const ITS_FILES_TESTS = [
  "api-client",
  "budget",
  "cases",
  "db",
  "dispatch",
  "fixtures",
  "ledger-lock",
  "live-deps",
  "live-ui",
  "orchestrator",
  "preflight",
  "redact",
  "report",
  "restore-evidence",
  "retry",
  "safety",
  "selection",
  "smoke-handoff",
  "startup",
  "worker-controller",
].map((name) => `${ITS_FILES_TEST_ROOT}/${name}.test.ts`);

// Apps through Composio. The route family mounts through one harness, and the
// turn-side owners (author, access, billing) meet in the apps service
// and the sandboxed broker, so most owners select one of these two groups.
const APPS_ROUTE_DB_TESTS = [
  "src/api/apps-composition.db.test.ts",
  "src/api/routes/__tests__/apps-catalog.db.test.ts",
  "src/api/routes/__tests__/apps-composio-webhook.db.test.ts",
  "src/api/routes/__tests__/apps-connections.db.test.ts",
];
const APPS_TURN_DB_TESTS = [
  "src/apps/__tests__/apps-agent-content.db.test.ts",
  "src/apps/__tests__/apps-turn-access.db.test.ts",
];
const FAKE_COMPOSIO_TESTS = [
  "src/account-deletion/app-connections.db.test.ts",
  "src/api/apps-composition.db.test.ts",
  "src/apps/app-auth-config.db.test.ts",
  ...APPS_TURN_DB_TESTS,
];
const appsMigration = (name: string, extra: readonly string[] = []): Record<string, readonly string[]> => ({
  [`src/db/migrations/${name}.sql`]: [`src/db/migrations/${name}.test.ts`, ...extra],
  [`src/db/migrations/${name}.down.sql`]: [`src/db/migrations/${name}.test.ts`],
});

// The dream safety stage's real-PostgreSQL fixture (screen, candidates,
// investigator tools, budget, and alert outbox).
const SAFETY_SCREEN_DB_TEST = "src/safety-screen/__tests__/safety-screen.db.test.ts";

// These worker sources are guarded by the root Lint ratchet instead of a worker test.
// Returning its contract test keeps --changed selection executable from worker-engine/.
const LINT_RATCHET_TEST = "../scripts/lint-ratchets.test.ts";
const LINT_OWNED_SURFACES = new Set(["src/projects/legacy-task-kind-allowlist.ts"]);

const FOCUSED_TESTS_BY_SURFACE: Readonly<Record<string, readonly string[]>> = {
  "src/projects/project-runtime-move.ts": ["src/projects/__tests__/project-runtime-move.test.ts"],
  // Team groups: the access rule, its readers, team-secret paths and the owner's routes.
  "src/agent/agent-tool-credentials.ts": [
    "src/agent/__tests__/agent-tool-credentials.test.ts",
    "src/integrations/__tests__/figma-token-resolver.test.ts",
  ],
  "src/api/lib/agent-turn-admission.ts": ["src/api/routes/__tests__/turn-entry-route-admission.test.ts"],
  "src/api/middleware/video-project-access.ts": [
    "src/sandbox/__tests__/video-studio-proxy.test.ts",
    "src/api/routes/__tests__/video-studio.test.ts",
  ],
  "src/api/routes/chat-core-routes.ts": ["src/api/routes/chat-core-routes.test.ts"],
  "src/api/routes/connected.ts": ["src/api/routes/__tests__/connected.db.test.ts"],
  "src/api/routes/invites.ts": ["src/__tests__/invites.test.ts", ],
  "src/api/routes/project-favorites.ts": ["src/api/routes/__tests__/project-favorites.test.ts"],
  "src/api/routes/sidebar-navigation.ts": [
    "src/api/routes/__tests__/sidebar-navigation.test.ts",
    "src/api/routes/__tests__/sidebar-navigation.mount.test.ts",
    "src/marketplace/__tests__/talent-task-view.db.test.ts",
    "src/api/routes/__tests__/sidebar-unread-content-at.db.test.ts",
    "src/api/routes/__tests__/sidebar-navigation-pages.db.test.ts",
  ],
  "src/api/routes/team-settings-route-entries.ts": ["src/api/routes/team-settings-route-entries.test.ts"],
  "src/api/routes/teams.ts": ["src/__tests__/teams.test.ts", ],
  "src/api/routes/video-studio.ts": ["src/api/routes/__tests__/video-studio.test.ts"],
  "src/api/sse-access-revalidation.ts": [
    "src/api/__tests__/sse-access-revalidation.test.ts",
    "src/api/__tests__/sse-access-revalidation.db.test.ts",
  ],
  "src/chat/detail.ts": ["src/api/routes/chat-core-routes.test.ts", "src/chat/detail.db.test.ts"],
  "src/chat/seen.ts": ["src/api/routes/chat-core-routes.test.ts", "src/chat/messages.db.test.ts"],
  "src/integrations/figma-token-resolver.ts": ["src/integrations/__tests__/figma-token-resolver.test.ts"],
  "src/projects/viewer-scope.ts": [
    "src/projects/__tests__/viewer-scope.test.ts",
    "src/projects/__tests__/collaboration.test.ts",
  ],
  "src/queue/__tests__/agent-worker-test-kit.ts": [
    "src/queue/__tests__/agent-worker-app-budget-pause.test.ts",
    "src/queue/__tests__/agent-worker-failed-turn-reply.test.ts",
    "src/queue/__tests__/agent-worker-job-ownership.test.ts",
    "src/queue/__tests__/agent-worker-project-vm-restart.test.ts",
    "src/queue/__tests__/agent-worker-replay-fence.test.ts",
    "src/queue/__tests__/agent-worker-start-fence.test.ts",
    "src/queue/__tests__/agent-worker-stop-first-message.test.ts",
    "src/queue/__tests__/agent-worker-stop-follow-up.test.ts",
    "src/queue/__tests__/agent-worker-turn-spend-ceiling.test.ts",
    "src/queue/__tests__/agent-worker-auto-compaction.db.test.ts",
    "src/queue/__tests__/agent-worker-budget-quota.test.ts",
    "src/queue/__tests__/agent-worker-final-delivery.test.ts",
    "src/queue/__tests__/agent-worker-kit-contract.test.ts",
    "src/queue/__tests__/agent-worker-prompt-shutdown.test.ts",
    "src/queue/__tests__/agent-worker-queued-message.test.ts",
    "src/queue/__tests__/agent-worker-recovery-resume.test.ts",
    "src/queue/__tests__/agent-worker-skills-mcp.test.ts",
    "src/queue/__tests__/agent-worker-terminal-crash-owner.db.test.ts",
    "src/queue/__tests__/agent-worker-usage-accounting.test.ts",
  ],
  "src/queue/__tests__/agent-worker-test-fixtures.ts": [
    "src/queue/__tests__/agent-worker-auto-compaction.db.test.ts",
    "src/queue/__tests__/agent-worker-budget-quota.test.ts",
    "src/queue/__tests__/agent-worker-final-delivery.test.ts",
    "src/queue/__tests__/agent-worker-prompt-shutdown.test.ts",
    "src/queue/__tests__/agent-worker-queued-message.test.ts",
    "src/queue/__tests__/agent-worker-recovery-resume.test.ts",
    "src/queue/__tests__/agent-worker-skills-mcp.test.ts",
    "src/queue/__tests__/agent-worker-terminal-crash-owner.db.test.ts",
    "src/queue/__tests__/agent-worker-usage-accounting.test.ts",
  ],
  "src/scheduling/schedule-access.ts": [
    "src/api/routes/__tests__/scheduled-runs-access.test.ts",
    "src/agent/capabilities/__tests__/schedule-tool-access.test.ts",
  ],
  "src/video-studio/agent-chat-binding.ts": ["src/tools/__tests__/mcp-video-studio-db.test.ts"],
  "src/connect/principal.ts": ["src/connect/trust-root.test.ts", "src/connect/oauth/routes.test.ts"],
  "src/connect/contracts.ts": ["src/connect/l5-contracts.test.ts"],
  "src/connect/cursor.ts": ["src/connect/l5-contracts.test.ts"],
  "src/connect/dto.ts": ["src/connect/l5-contracts.test.ts"],
  "src/connect/errors.ts": ["src/connect/l5-contracts.test.ts"],
  "src/connect/services/projects.ts": ["src/connect/l5-services.db.test.ts"],
  "src/connect/services/project-files.ts": ["src/connect/l5-services.test.ts", "src/connect/l5-services.db.test.ts"],
  "src/connect/services/chats.ts": ["src/connect/l5-services.db.test.ts"],
  "src/connect/services/runs.ts": ["src/connect/services/runs.test.ts", "src/connect/services/runs.db.test.ts"],
  "src/connect/services/run-admission.ts": [
    "src/connect/services/runs.test.ts",
    "src/connect/services/runs.db.test.ts",
  ],
  "src/connect/services/run-projection.ts": [
    "src/connect/services/runs.test.ts",
    "src/connect/services/runs.db.test.ts",
  ],
  "src/connect/tokens.ts": ["src/connect/trust-root.test.ts"],
  "src/connect/scrub.ts": ["src/connect/trust-root.test.ts"],
  "src/connect/bearer.ts": ["src/connect/trust-root.test.ts", "src/connect/store.db.test.ts"],
  "src/connect/hosted/route.ts": [
    "src/connect/hosted/route.test.ts",
    "src/connect/hosted/route.db.test.ts",
    "src/connect/tools/registry.test.ts",
    "src/connect/tools/runs.test.ts",
  ],
  "src/connect/tools/index.ts": ["src/connect/tools/registry.test.ts", "src/connect/tools/runs.test.ts"],
  "src/connect/tools/projects.ts": ["src/connect/tools/registry.test.ts"],
  "src/connect/tools/files.ts": ["src/connect/tools/registry.test.ts"],
  "src/connect/tools/chats.ts": ["src/connect/tools/registry.test.ts"],
  "src/connect/tools/runs.ts": ["src/connect/tools/runs.test.ts", "src/connect/hosted/route.test.ts"],
  "src/connect/store.ts": ["src/api/routes/connect-routes.test.ts", "src/connect/store.db.test.ts"],
  "src/api/routes/connect-keys.ts": ["src/api/routes/connect-routes.test.ts"],
  "src/api/routes/connect-grants.ts": ["src/api/routes/connect-routes.test.ts"],
  "src/api/server-route-connect-entries.ts": [
    "src/api/server-route-connect-entries.test.ts",
    "src/connect/hosted/route.test.ts",
  ],
  "src/connect/oauth/contracts.ts": ["src/connect/oauth/contracts.test.ts", "src/connect/oauth/routes.db.test.ts"],
  "src/connect/oauth/routes.ts": ["src/connect/oauth/routes.test.ts", "src/connect/oauth/routes.db.test.ts"],
  "src/connect/public-origin.ts": ["src/connect/public-origin.test.ts", "src/connect/oauth/routes.test.ts"],
  "src/connect/public-paths.ts": [
    "src/connect/public-paths.test.ts",
    "src/api/__tests__/pre-auth-mutation-rate-limit.test.ts",
  ],
  "src/api/pre-auth-mutation-rate-limit.ts": ["src/api/__tests__/pre-auth-mutation-rate-limit.test.ts"],
  "src/db/migrations/328-connect-trust-root.sql": ["src/db/migrations/328-connect-trust-root.db.test.ts"],
  "src/db/migrations/328-connect-trust-root.down.sql": ["src/db/migrations/328-connect-trust-root.db.test.ts"],
  "src/monitoring/provider-subscription-usage.ts": ["src/monitoring/__tests__/provider-subscription-usage.test.ts"],
  "src/api/routes/mcp-custom-servers.ts": [
    "src/api/routes/__tests__/mcp-custom-servers.test.ts",
    "src/api/routes/__tests__/mcp-custom-servers.db.test.ts",
    "src/api/routes/__tests__/custom-mcp-oauth-routes.test.ts",
  ],
  "src/api/routes/custom-mcp-oauth-routes.ts": [
    "src/api/routes/__tests__/custom-mcp-oauth-routes.test.ts",
    "src/api/routes/__tests__/apps-connections.test.ts",
  ],
  "src/agent/custom-mcp-oauth.ts": [
    "src/agent/__tests__/custom-mcp-oauth.test.ts",
    "src/agent/__tests__/custom-mcp-user-token.db.test.ts",
    "src/api/routes/__tests__/custom-mcp-oauth-routes.test.ts",
    "src/api/routes/__tests__/mcp-custom-servers.test.ts",
  ],
  "src/agent/custom-mcp-user-token.ts": [
    "src/agent/__tests__/custom-mcp-user-token.db.test.ts",
    "src/agent/__tests__/mcp-bindings.test.ts",
  ],
  "src/security/pinned-request.ts": [
    "src/security/__tests__/pinned-request.test.ts",
    "src/agent/__tests__/pinned-public-fetch.test.ts",
    "src/agent/__tests__/mcp-remote-probe.test.ts",
  ],
  "src/api/routes/custom-mcp-oauth-chain.ts": [
    "src/api/routes/__tests__/custom-mcp-oauth-routes.test.ts",
    "src/api/routes/__tests__/apps-connections.test.ts",
  ],
  "src/agent/pinned-public-fetch.ts": [
    "src/agent/__tests__/pinned-public-fetch.test.ts",
    "src/agent/__tests__/custom-mcp-oauth.test.ts",
    "src/tools/imagegen/__tests__/inline-image-fit.test.ts",
  ],
  "src/api/routes/mcp-installation-ops.ts": ["src/api/routes/__tests__/mcp-installation-ops.test.ts"],
  "src/api/routes/mcp.ts": ["src/api/routes/__tests__/mcp.test.ts"],
  "src/api/routes/mcp-status.ts": ["src/api/routes/__tests__/mcp-status.test.ts"],
  "src/api/routes/agent-message-apps.ts": ["src/api/routes/__tests__/agent-message-apps.test.ts"],
  "src/agent/mcp-manifest.ts": ["src/agent/__tests__/mcp-manifest.test.ts"],
  "src/agent/mcp-permissions.ts": ["src/agent/__tests__/mcp-permissions.test.ts"],
  "src/agent/mcp-remote-probe.ts": [
    "src/api/routes/__tests__/mcp-custom-servers.test.ts",
    "src/tools/__tests__/mcp-remote-proxy.test.ts",
  ],
  "src/tools/mcp-remote-proxy.ts": ["src/tools/__tests__/mcp-remote-proxy.test.ts"],
  "src/agent/providers/opencode/mcp-config.ts": ["src/agent/providers/opencode/__tests__/mcp-config.test.ts"],
  "src/agent/mcp-mention-prompt.ts": ["src/agent/__tests__/mcp-mention-prompt.test.ts"],
  "src/queue/agent-turn-author.ts": ["src/queue/__tests__/agent-turn-author.test.ts"],
  "src/tools/__tests__/fixtures/custom-mcp-http-fixture.ts": [
    "src/api/routes/__tests__/mcp-custom-servers.test.ts",
    "src/tools/__tests__/custom-mcp-http-fixture.test.ts",
  ],
  "src/db/migrations/338-project-folders-cycle-check-any-depth.sql": [
    "src/project-files/__tests__/drive-folder-and-move.db.test.ts",
    "src/project-files/__tests__/drive-mirror-files-store.db.test.ts",
    "src/agent/__tests__/project-ignore-durability.db.test.ts",
  ],
  "src/db/migrations/338-project-folders-cycle-check-any-depth.down.sql": [
    "src/project-files/__tests__/drive-folder-and-move.db.test.ts",
    "src/project-files/__tests__/drive-mirror-files-store.db.test.ts",
    "src/agent/__tests__/project-ignore-durability.db.test.ts",
  ],
  "src/db/migrations/307-team-custom-proxy-flag.sql": ["src/db/migrations/307-team-custom-proxy-flag.test.ts"],
  "src/db/migrations/307-team-custom-proxy-flag.down.sql": ["src/db/migrations/307-team-custom-proxy-flag.test.ts"],
  "src/db/migrations/356-team-budgets.sql": ["src/db/migrations/356-team-budgets.test.ts"],
  "src/db/migrations/356-team-budgets.down.sql": ["src/db/migrations/356-team-budgets.test.ts"],
  "src/db/migrations/305-mcp-user-scope-bindings.sql": ["src/db/migrations/305-mcp-user-scope-bindings.test.ts"],
  "src/db/migrations/305-mcp-user-scope-bindings.down.sql": ["src/db/migrations/305-mcp-user-scope-bindings.test.ts"],
  "src/db/migrations/315-tasks-status-on-hold.sql": ["src/db/migrations/315-tasks-status-on-hold.test.ts"],
  "src/db/migrations/320-runtime-studio-tools-audience.sql": [
    "src/db/migrations/320-runtime-studio-tools-audience.test.ts",
  ],
  "src/db/migrations/320-runtime-studio-tools-audience.down.sql": [
    "src/db/migrations/320-runtime-studio-tools-audience.test.ts",
  ],
  "src/db/migrations/315-tasks-status-on-hold.down.sql": ["src/db/migrations/315-tasks-status-on-hold.test.ts"],
  "src/db/migrations/319-keychain-entries.sql": ["src/db/migrations/319-keychain-entries.test.ts"],
  "src/db/migrations/319-keychain-entries.down.sql": ["src/db/migrations/319-keychain-entries.test.ts"],
  "src/secrets/keychain.ts": ["src/secrets/__tests__/keychain.test.ts", "src/keychain/__tests__/repository.db.test.ts"],
  "src/shared/keychain-name.ts": [
    "src/shared/__tests__/keychain-name.test.ts",
    "src/keychain/__tests__/resolve.test.ts",
  ],
  "src/shared/keychain-sealed.ts": ["src/shared/__tests__/keychain-sealed.test.ts"],
  "src/keychain/resolve.ts": ["src/keychain/__tests__/resolve.test.ts"],
  "src/keychain/repository.ts": [
    "src/keychain/__tests__/repository.db.test.ts",
    "src/api/routes/__tests__/keychain.test.ts",
  ],
  "src/api/routes/keychain.ts": ["src/api/routes/__tests__/keychain.test.ts"],
  "src/agent/user-profile-context.ts": ["src/agent/__tests__/user-profile-context.test.ts"],
  // Which row counts as a user turn, and the typed turn an answer belongs to.
  "src/agent/user-turn-message-types.ts": [
    "src/agent/__tests__/answer-turn-readers.db.test.ts",
    "src/agent/__tests__/session.test.ts",
    "src/agent/__tests__/user-profile-context.test.ts",
  ],
  "src/api/lib/standing-turn-selection.ts": [
    "src/api/lib/__tests__/standing-turn-selection.test.ts",
    "src/agent/__tests__/answer-turn-readers.db.test.ts",
  ],
  "src/api/authenticated-upload-chunk-admission.ts": ["src/api/authenticated-upload-chunk-admission.test.ts"],
  "src/api/upload-mutation-rate-limit.ts": ["src/api/__tests__/upload-mutation-rate-limit.test.ts"],
  "src/api/routes/files-mutation-handlers.ts": [
    "src/api/routes/__tests__/files-mutation-handlers.test.ts",
    "src/api/routes/__tests__/files-workspace-lifecycle.db.test.ts",
  ],
  "src/api/routes/canvas-items.ts": [
    "src/api/routes/__tests__/canvas-items.test.ts",
    "src/db/migrations/056-projects-files.test.ts",
  ],
  "src/project-context/project-context-helpers.ts": [
    "src/project-context/__tests__/project-context-helpers.test.ts",
    "src/db/migrations/056-projects-files.test.ts",
  ],
  "src/api/routes/files.ts": [
    "src/api/routes/__tests__/files.test.ts",
    "src/api/routes/__tests__/files-public-metadata.db.test.ts",
    "src/api/routes/__tests__/files-workspace-lifecycle.db.test.ts",
    "src/api/routes/__tests__/upload-chunk-routes.mount.test.ts",
  ],
  "src/api/routes/workspace-rollout-mutation-fence.ts": [
    "src/api/routes/__tests__/workspace-rollout-mutation-fence.test.ts",
    "src/api/routes/__tests__/files-workspace-lifecycle.db.test.ts",
  ],
  "src/api/routes/memory.ts": ["src/api/routes/__tests__/memory.test.ts"],
  "src/api/utils.ts": ["src/api/__tests__/read-json-body.test.ts", "src/api/routes/__tests__/memory.test.ts"],
  "src/memory/memory-broker-contract.ts": [
    "src/sandbox/proxy/__tests__/memory.test.ts",
    "src/tools/__tests__/mcp-memory.test.ts",
  ],
  "src/memory/memory-parser.ts": ["src/memory/__tests__/memory-parser.test.ts"],
  "src/memory/memory-prompt.ts": ["src/memory/__tests__/memory-prompt.test.ts"],
  "src/memory/memory-service.ts": [
    "src/memory/__tests__/memory-service.test.ts",
    "src/memory/__tests__/memory-service.db.test.ts",
  ],
  "src/memory/memory-turn-capability.ts": [
    "src/memory/__tests__/memory-turn-capability.test.ts",
    "src/agent/__tests__/answer-turn-readers.db.test.ts",
  ],
  "src/memory/memory-refresh-request.ts": ["src/memory/__tests__/memory-refresh-request.test.ts"],
  "src/memory/memory-refresh-service.ts": [
    "src/memory/__tests__/memory-refresh-service.test.ts",
    "src/memory/__tests__/memory-refresh-service.db.test.ts",
  ],
  "src/memory/memory-refresh-provider.ts": ["src/memory/__tests__/memory-refresh-provider.test.ts"],
  "src/memory/memory-refresh-daemon.ts": ["src/memory/__tests__/memory-refresh-daemon.test.ts"],
  "src/memory/memory-refresh-composition.ts": ["src/memory/__tests__/memory-refresh-composition.test.ts"],
  "src/db/migrations/262-personal-memory-refresh.sql": ["src/memory/__tests__/memory-refresh-service.db.test.ts"],
  "src/db/migrations/262-personal-memory-refresh.down.sql": ["src/memory/__tests__/memory-refresh-service.db.test.ts"],
  "src/db/migrations/263-memory-refresh-cursor-authority.down.sql": [
    "src/db/migrations/263-memory-refresh-cursor-authority.test.ts",
  ],
  "src/db/migrations/263-memory-refresh-cursor-authority.sql": [
    "src/db/migrations/263-memory-refresh-cursor-authority.test.ts",
  ],
  "src/tools/broker-response.ts": ["src/tools/__tests__/broker-response.test.ts"],
  "src/tools/browser/browse-broker-client.ts": ["src/tools/browser/__tests__/browse-broker-client.test.ts"],
  "src/tools/mcp-memory.ts": ["src/tools/__tests__/mcp-memory.test.ts"],
  "src/tools/mcp-project-files-client.ts": [
    "src/tools/__tests__/mcp-project-files-client-mutations.test.ts",
    "src/tools/__tests__/mcp-project-files-client-no-answer.test.ts",
  ],
  "src/tools/mcp-templates-rag-client.ts": ["src/tools/__tests__/mcp-templates-rag-client.test.ts"],
  "src/api/routes/memory-transfer.ts": ["src/api/routes/memory-transfer.test.ts"],
  "src/projects/collaboration.ts": [
    "src/api/middleware/__tests__/viewer-agent-access.test.ts",
    "src/api/routes/__tests__/task-archive.test.ts",
    "src/projects/task-access.test.ts",
    "src/projects/__tests__/effective-collaborator-equivalence.db.test.ts",
  ],
  "src/projects/project-transfer-service.ts": [
    "src/projects/__tests__/project-transfer-service.test.ts",
    "src/projects/__tests__/project-transfer-submission.db.test.ts",
    "src/queue/__tests__/transfer-chat-follow-up-settlement.db.test.ts",
  ],
  "src/projects/transfer-broker-contract.ts": [
    "src/projects/__tests__/transfer-turn-capability.test.ts",
    "src/sandbox/proxy/__tests__/transfer.test.ts",
  ],
  "src/projects/transfer-turn-capability.ts": [
    "src/projects/__tests__/transfer-turn-capability.test.ts",
    "src/agent/__tests__/answer-turn-readers.db.test.ts",
  ],
  "src/sandbox/proxy/memory.ts": [
    "src/sandbox/proxy/__tests__/memory.test.ts",
    "src/agent/__tests__/answer-turn-readers.db.test.ts",
    "src/projects/__tests__/project-transfer-submission.db.test.ts",
  ],
  "src/sandbox/proxy/transfer.ts": [
    "src/sandbox/proxy/__tests__/transfer.test.ts",
    "src/agent/__tests__/answer-turn-readers.db.test.ts",
    "src/projects/__tests__/project-transfer-submission.db.test.ts",
  ],
  "src/tools/mcp-projects.ts": ["src/tools/__tests__/mcp-projects.test.ts"],
  "src/db/migrations/276-project-file-upload-chunks.down.sql": [
    "src/db/migrations/276-project-file-upload-chunks.test.ts",
  ],
  "src/db/migrations/276-project-file-upload-chunks.sql": ["src/db/migrations/276-project-file-upload-chunks.test.ts"],
  "src/db/migrations/277-account-deletion-upload-fence.down.sql": [
    "src/db/migrations/277-account-deletion-upload-fence.test.ts",
  ],
  "src/db/migrations/290-user-github-connections.sql": ["src/db/migrations/290-user-github-connections.test.ts"],
  "src/db/migrations/290-user-github-connections.down.sql": ["src/db/migrations/290-user-github-connections.test.ts"],
  "src/db/migrations/302-content-reports-and-ai-training.sql": [
    "src/db/migrations/302-content-reports-and-ai-training.test.ts",
  ],
  "src/db/migrations/302-content-reports-and-ai-training.down.sql": [
    "src/db/migrations/302-content-reports-and-ai-training.test.ts",
  ],
  "src/db/migrations/343-user-blocks-and-agent-message-reports.sql": [
    "src/db/migrations/343-user-blocks-and-agent-message-reports.test.ts",
  ],
  "src/db/migrations/343-user-blocks-and-agent-message-reports.down.sql": [
    "src/db/migrations/343-user-blocks-and-agent-message-reports.test.ts",
  ],
  "src/api/routes/content-reports.ts": [
    "src/api/routes/__tests__/content-reports.test.ts",
    "src/api/routes/__tests__/user-blocks.test.ts",
  ],
  "src/db/migrations/365-safety-report-investigation.sql": [
    SAFETY_SCREEN_DB_TEST,
  ],
  "src/safety-screen/dream-safety-stage.ts": ["src/memory/__tests__/memory-refresh-composition.test.ts"],
  "src/api/routes/admin-safety-reports.ts": ["src/api/server-route-account-safety-entries.test.ts"],
  "src/api/routes/user-blocks.ts": ["src/api/routes/__tests__/user-blocks.test.ts"],
  "src/api/lib/user-blocks.ts": ["src/api/routes/__tests__/user-blocks.test.ts"],
  "src/api/routes/ai-training-preference.ts": ["src/api/routes/__tests__/content-reports.test.ts"],
  "src/api/routes/admin-waitlist.ts": ["src/api/routes/__tests__/content-reports.test.ts"],
  "src/agent/providers/git-credential-env.ts": [
    "src/agent/providers/__tests__/git-credential-env.test.ts",
    "src/agent/providers/__tests__/git-credential-env-parity.test.ts",
    "src/agent/__tests__/loop-git-credential-redaction.test.ts",
  ],
  "src/agent/providers/claude/thin-core.ts": ["src/agent/providers/__tests__/git-credential-env-parity.test.ts"],
  "src/agent/providers/codex/thin-stream-parser.ts": ["src/agent/providers/codex/__tests__/thin-stream-parser.test.ts"],
  "src/agent/agent-call/contract.ts": ["src/agent/agent-call/__tests__/agent-call-contract.test.ts"],
  "src/agent/agent-call/runner.ts": [
    "src/agent/agent-call/__tests__/child-provider-auth.test.ts",
    "src/agent/run-agent/__tests__/turn-host.test.ts",
    "src/queue/__tests__/stopped-agent-call-child-usage.test.ts",
  ],
  // A child agent that ends before its provider reports usage: the child's own
  // transcript sizes, the $0 estimate, and the root turn's usage writer.
  "src/agent/agent-call/child-transcript-sizes.ts": ["src/queue/__tests__/stopped-agent-call-child-usage.test.ts"],
  "src/queue/unreported-turn-usage-estimate.ts": [
    "src/queue/__tests__/unreported-turn-usage-estimate.test.ts",
    "src/queue/__tests__/stopped-agent-call-child-usage.test.ts",
  ],
  "src/agent/agent-call/child-location-note.ts": ["src/agent/agent-call/__tests__/child-location-note.test.ts"],
  "src/agent/turn-unfinished-tools.ts": ["src/agent/__tests__/turn-unfinished-tools.test.ts"],
  "src/agent/agent-call/turn-runner.ts": [
    "src/agent/run-agent/__tests__/run-agent-loop.test.ts",
    "src/agent/__tests__/loop.test.ts",
  ],
  // run_agent: the agent-facing contract, the owning turn's host, the cross-worker relay, and its transports.
  "src/agent/run-agent/contract.ts": [
    "src/agent/run-agent/__tests__/contract.test.ts",
    "src/agent/run-agent/__tests__/cross-worker.test.ts",
    "src/sandbox/proxy/__tests__/studio-tools-agents.test.ts",
  ],
  "src/agent/run-agent/turn-host.ts": [
    "src/agent/run-agent/__tests__/turn-host.test.ts",
    "src/agent/run-agent/__tests__/run-agent-loop.test.ts",
    "src/sandbox/proxy/__tests__/studio-tools-agents.test.ts",
  ],
  "src/agent/run-agent/cross-worker.ts": [
    "src/agent/run-agent/__tests__/cross-worker.test.ts",
    "src/agent/run-agent/__tests__/cross-worker-redis.integration.test.ts",
    "src/agent/run-agent/__tests__/run-agent-loop.test.ts",
  ],
  "src/agent/run-agent/__tests__/fake-redis.ts": [
    "src/agent/run-agent/__tests__/cross-worker.test.ts",
    "src/agent/__tests__/live-turn-relay.test.ts",
    "src/agent/__tests__/live-turn-relay.db.test.ts",
  ],
  "src/agent/run-agent/__tests__/run-to-answer.ts": [
    "src/agent/run-agent/__tests__/run-agent-loop.test.ts",
    "src/agent/run-agent/__tests__/run-agent-security.test.ts",
    "src/agent/run-agent/__tests__/turn-host.test.ts",
  ],
  "src/agent/capabilities/run-agent-tool.ts": ["src/sandbox/proxy/__tests__/studio-tools-agents.test.ts"],
  "src/agent/runtime-capabilities.ts": ["src/agent/__tests__/runtime-capabilities.test.ts"],
  "src/monitoring/token-usage-attempt.ts": [
    "src/monitoring/token-usage-attempt.test.ts",
    "src/agent/run-agent/__tests__/turn-host.test.ts",
  ],
  "src/agent/providers/codex/thin-runtime.ts": ["src/agent/providers/__tests__/git-credential-env-parity.test.ts"],
  "src/integrations/user-github-connection.ts": [
    "src/integrations/__tests__/user-github-connection.test.ts",
    "src/api/routes/__tests__/user-github-connection.test.ts",
  ],
  "src/api/routes/user-github-connection.ts": ["src/api/routes/__tests__/user-github-connection.test.ts"],
  "src/api/personal-connection-composition.ts": ["src/api/routes/__tests__/user-github-connection.test.ts"],
  "src/db/migrations/277-account-deletion-upload-fence.sql": [
    "src/db/migrations/277-account-deletion-upload-fence.test.ts",
  ],
  "src/agent/capabilities/video-studio-tool.ts": ["src/agent/capabilities/__tests__/video-studio-tool.test.ts"],
  "src/figma/fig-parse-worker.ts": [
    "src/figma/fig-parse-worker.test.ts",
    "src/figma/fig-parse-worker-rollout-fence.db.test.ts",
  ],
  "src/project-files/project-file-retention.ts": [
    "src/project-files/__tests__/project-file-retention.test.ts",
    "src/project-files/__tests__/project-file-retention-rollout-fence.db.test.ts",
  ],
  "src/project-files/upload-chunk-worker.ts": [
    "src/project-files/__tests__/upload-chunk-worker.test.ts",
    "src/project-files/__tests__/upload-chunks.db.test.ts",
  ],
  "src/project-files/upload-chunks.ts": [
    "src/project-files/__tests__/upload-chunks.test.ts",
    "src/project-files/__tests__/upload-chunks.db.test.ts",
  ],
  "src/agent/runtime-capability-digests.ts": ["src/agent/__tests__/runtime-capabilities.test.ts"],
  "src/api/routes/files-content-handlers.ts": ["src/api/routes/__tests__/files-stream-head.test.ts"],
  "src/api/routes/files-helpers.ts": ["src/api/routes/__tests__/files-stream-head.test.ts"],
  "src/api/routes/project-video-writes.ts": ["src/api/routes/__tests__/project-video-writes.test.ts"],
  "src/db/migrations/254-video-jobs-canonical-project.down.sql": [
    "src/db/migrations/254-video-jobs-canonical-project.test.ts",
  ],
  "src/db/migrations/254-video-jobs-canonical-project.sql": [
    "src/db/migrations/254-video-jobs-canonical-project.test.ts",
  ],
  "src/queue/video-generation-worker.ts": [
    "src/queue/__tests__/video-generation-worker.test.ts",
    "src/queue/__tests__/video-generation-worker-canonical.test.ts",
  ],
  "src/sandbox/proxy/video-studio.ts": [
    "src/sandbox/__tests__/video-studio-proxy.test.ts",
    "src/video-studio/__tests__/canonical-video-still-generating.db.test.ts",
  ],
  "src/tools/mcp-video-studio-client.ts": [
    "src/tools/__tests__/mcp-video-studio-client.test.ts",
    "src/video-studio/__tests__/generated-media-delivery.test.ts",
  ],
  "src/video-studio/agent-broker-contract.ts": [
    "src/sandbox/__tests__/video-studio-proxy.test.ts",
    "src/video-studio/__tests__/generated-media-delivery.test.ts",
  ],
  "src/video-studio/canonical-generation-completion.ts": [
    "src/video-studio/__tests__/canonical-generation-completion.test.ts",
    "src/video-studio/__tests__/canonical-generation-completion.db.test.ts",
  ],
  "src/video-studio/canonical-take-writer.ts": ["src/video-studio/__tests__/canonical-take-writer.test.ts"],
  "src/video-studio/job-actions.ts": ["src/video-studio/__tests__/job-actions.test.ts"],
  "src/video-studio/storyboard-draft.ts": ["src/video-studio/__tests__/storyboard-draft.test.ts"],
  "src/api/middleware/cors.ts": ["src/api/middleware/__tests__/cors.test.ts"],
  "src/project-files/canonical-project-file-path.ts": [
    "src/project-files/__tests__/canonical-project-file-path.test.ts",
  ],
  "src/project-files/canonical-project-workspace-write.ts": [
    "src/project-files/__tests__/canonical-project-workspace-write.test.ts",
    "src/project-files/__tests__/canonical-project-workspace-write.db.test.ts",
  ],
  "src/video-studio/canonical-generation-result.ts": [
    "src/video-studio/__tests__/canonical-generation-completion.db.test.ts",
    "src/video-studio/__tests__/canonical-video-still-generating.db.test.ts",
  ],
  "src/video-studio/generated-media-delivery.ts": ["src/video-studio/__tests__/generated-media-delivery.test.ts"],
  "src/agent/capabilities/metadata.ts": ["src/agent/capabilities/__tests__/metadata.test.ts"],
  "src/agent/capabilities/skill-tool.ts": ["src/agent/capabilities/__tests__/skill-tool.test.ts"],
  "src/agent/prompt-skill-bindings.ts": ["src/agent/__tests__/prompt-skill-bindings.test.ts"],
  "src/agent/runtime-manual-skill-materialization.ts": [
    "src/agent/__tests__/runtime-manual-skill-materialization.test.ts",
    "src/agent/__tests__/saved-skill-catalog-native-discovery.test.ts",
  ],
  "src/agent/skill-bindings.ts": ["src/agent/__tests__/skill-bindings.test.ts"],
  "src/agent/workspace-seed.ts": [
    "src/agent/__tests__/workspace-seed.test.ts",
    "src/agent/__tests__/project-ignore-durability.db.test.ts",
  ],
  "src/agent/project-ignore-file-reader.ts": ["src/agent/__tests__/project-ignore-durability.db.test.ts"],
  "src/agent/project-ignore-hint.ts": ["src/agent/__tests__/project-ignore-hint.test.ts"],
  "src/agent/prompt-attachments.ts": [
    "src/agent/__tests__/loop-prompt.test.ts",
    "src/agent/__tests__/prompt-attachments.test.ts",
  ],
  "src/agent/task-conversation-query.ts": [
    "src/agent/__tests__/task-conversation-query.test.ts",
    "src/agent/__tests__/task-conversation-settlement.db.test.ts",
    "src/api/routes/__tests__/agent-task-conversation.test.ts",
  ],
  "src/agent/question-handoff.ts": [
    "src/agent/__tests__/questions.db.test.ts",
    "src/agent/__tests__/questions.test.ts",
    "src/agent/__tests__/live-turn-relay.db.test.ts",
  ],
  "src/agent/session-terminal.ts": [
    "src/agent/__tests__/session-finalize.test.ts",
    "src/agent/__tests__/session-finalize.db.test.ts",
    "src/queue/__tests__/terminal-session-settlement.test.ts",
    "src/queue/__tests__/terminal-session-settlement.db.test.ts",
    // A restarted question answer's terminal ownership resolves through `answerOwningUserTurnIdSql`.
    "src/agent/__tests__/session.test.ts",
    // Runaway archival settles a queued post whose user row is not written yet.
    "src/queue/__tests__/runaway-guard-owed-post-loop.db.test.ts",
  ],
  // The brief planner (AWE-242): its pure planner pieces, its plan row, and the
  // routes that drive the state machine through the real dispatcher.
  "src/agent/brief-planner/planner.ts": [
    "src/agent/brief-planner/__tests__/planner-catalog.test.ts",
    "src/agent/brief-planner/__tests__/planner-regressions.test.ts",
    "src/api/routes/__tests__/brief-planner-scenarios.test.ts",
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
  ],
  "src/agent/brief-planner/playbook.ts": ["src/agent/brief-planner/__tests__/planner-catalog.test.ts"],
  "src/agent/brief-planner/planning-progress.ts": [
    "src/agent/brief-planner/__tests__/planning-progress.test.ts",
    "src/api/routes/__tests__/agent-task-move.db.test.ts",
    "src/api/__tests__/task-db.test.ts",
  ],
  // The planner harness (#4715): its rules, model adapter, plan store and decisions.
  // The module's own doc: no code reads it, so the boundaries test (the module's shape) is its focused check.
  "src/modules/planner/MODULE.md": ["src/modules/__tests__/module-boundaries.test.ts"],
  "src/modules/planner/index.ts": [
    "src/modules/__tests__/module-boundaries.test.ts",
    "src/modules/planner/__tests__/plan-round.test.ts",
  ],
  "src/modules/planner/domain/rules.ts": [
    "src/modules/planner/__tests__/rules.test.ts",
    "src/modules/planner/__tests__/plan-round.test.ts",
  ],
  "src/modules/planner/domain/catalog.ts": [
    "src/modules/planner/__tests__/rules.test.ts",
    "src/modules/planner/__tests__/plan-round.test.ts",
    "src/agent/brief-planner/__tests__/planner-catalog.test.ts",
    "src/agent/brief-planner/__tests__/planner-regressions.test.ts",
  ],
  "src/modules/planner/domain/decision.ts": [
    "src/modules/planner/__tests__/plan-round.test.ts",
    "src/db/migrations/436-planner-decisions.test.ts",
  ],
  "src/modules/planner/application/plan-round.ts": [
    "src/modules/planner/__tests__/plan-round.test.ts",
    "src/agent/brief-planner/__tests__/planner-regressions.test.ts",
    "src/api/routes/__tests__/brief-planner-scenarios.test.ts",
  ],
  "src/modules/planner/application/record-plan-decision.ts": ["src/db/migrations/436-planner-decisions.test.ts"],
  "src/modules/planner/infra/anthropic-planner-model.ts": [
    "src/modules/planner/__tests__/anthropic-planner-model.test.ts",
    "src/agent/brief-planner/__tests__/brand-lookup.test.ts",
  ],
  "src/modules/planner/infra/planner-reply.ts": ["src/modules/planner/__tests__/anthropic-planner-model.test.ts"],
  // The local-only scripted planner (#4710) and the one place that chooses the model.
  "src/modules/planner/infra/scripted-planner-model.ts": [
    "src/modules/planner/__tests__/scripted-planner-model.test.ts",
  ],
  "src/modules/planner/infra/planner-model.ts": ["src/modules/planner/__tests__/scripted-planner-model.test.ts"],
  "src/modules/planner/infra/planner-prompt.ts": [
    "src/modules/planner/__tests__/plan-round.test.ts",
    "src/agent/brief-planner/__tests__/planner-regressions.test.ts",
    "src/agent/brief-planner/__tests__/brand-lookup.test.ts",
  ],
  "src/modules/planner/infra/plan-decision-repository.ts": ["src/db/migrations/436-planner-decisions.test.ts"],
  "src/modules/planner/infra/planner-claim-repository.ts": [
    "src/db/migrations/436-planner-decisions.test.ts",
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
    "src/agent/brief-planner/__tests__/sites.db.test.ts",
  ],
  "src/api/routes/__tests__/planner-claims-fake.ts": [
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
    "src/api/routes/__tests__/brief-planner-scenarios.test.ts",
  ],
  "src/modules/planner/infra/brief-plan-codec.ts": ["src/modules/planner/__tests__/brief-plan-repository.db.test.ts"],
  // The brief planner's bridges to the harness: the inputs a round reads, the
  // build, the test planner and the progress stream.
  "src/agent/brief-planner/plan-inputs.ts": ["src/api/routes/__tests__/brief-planner-brand.test.ts"],
  "src/agent/brief-planner/plan-build.ts": ["src/api/routes/__tests__/brief-planner-brand.test.ts"],
  "src/agent/brief-planner/__tests__/scripted-planner.ts": [
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
    "src/agent/brief-planner/__tests__/sites.db.test.ts",
  ],
  "src/modules/planner/infra/brief-plan-repository.ts": [
    "src/modules/planner/__tests__/brief-plan-repository.db.test.ts",
    "src/agent/brief-planner/__tests__/planning-progress.test.ts",
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
  ],
  "src/db/migrations/436-planner-decisions.sql": ["src/db/migrations/436-planner-decisions.test.ts"],
  "src/db/migrations/436-planner-decisions.down.sql": ["src/db/migrations/436-planner-decisions.test.ts"],
  "src/db/migrations/408-brief-planner.sql": ["src/modules/planner/__tests__/brief-plan-repository.db.test.ts"],
  "src/db/migrations/408-brief-planner.down.sql": ["src/modules/planner/__tests__/brief-plan-repository.db.test.ts"],
  // The planning step (AWE-243): the context a planned task carries to its build.
  "src/db/migrations/409-brief-planner-submission-context.sql": [
    "src/modules/planner/__tests__/brief-plan-repository.db.test.ts",
  ],
  "src/db/migrations/409-brief-planner-submission-context.down.sql": [
    "src/modules/planner/__tests__/brief-plan-repository.db.test.ts",
  ],
  // A remix (AWE-245): the remix topics and the template title read from the clone's receipt.
  "src/agent/brief-planner/remix.ts": [
    "src/agent/brief-planner/__tests__/planner-catalog.test.ts",
    "src/agent/brief-planner/__tests__/planning-progress.test.ts",
  ],
  "src/agent/brief-planner/compose-brief.ts": [
    // `readStoredBrief` is the stored-message boundary both the retry and the
    // REST transcript read the brief through.
    "src/api/lib/__tests__/agent-message-retry.test.ts",
    "src/agent/__tests__/task-conversation-display.test.ts",
  ],
  "src/modules/planner/application/read-planner-decision.ts": ["src/db/migrations/436-planner-decisions.test.ts"],
  "src/agent/brief-planner/service.ts": ["src/api/routes/__tests__/brief-planner-brand.test.ts"],
  // The brand the planner finds (AWE-244): the lookup, its lifecycle, the
  // team's saved brand, the logo it stores and the migration behind it.
  "src/agent/brief-planner/brand-lookup.ts": [
    "src/agent/brief-planner/__tests__/brand-lookup.test.ts",
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
  ],
  "src/agent/brief-planner/brand-service.ts": [
    "src/agent/brief-planner/__tests__/brand-service.test.ts",
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
  ],
  "src/agent/brief-planner/team-brand.ts": [
    "src/agent/brief-planner/__tests__/team-brand.test.ts",
    "src/api/routes/__tests__/brief-planner-brand.test.ts",
  ],
  "src/api/routes/brand-logo.ts": [
    "src/api/routes/__tests__/brand-logo.test.ts",
    "src/agent/brief-planner/__tests__/brand-service.test.ts",
  ],
  // The brand logo reuses the team logo's reader (types, pixel cap, version).
  "src/api/routes/team-logo.ts": [
    "src/api/routes/__tests__/team-logo.test.ts",
    "src/api/routes/__tests__/brand-logo.test.ts",
  ],
  "src/db/migrations/411-brand-configs-brand.sql": ["src/modules/planner/__tests__/brief-plan-repository.db.test.ts"],
  "src/db/migrations/411-brand-configs-brand.down.sql": [
    "src/modules/planner/__tests__/brief-plan-repository.db.test.ts",
  ],
  // The crawl's brand mode and the brand logo's storage key.
  "src/lib/url-import/url-crawler.ts": [
    "src/lib/url-import/__tests__/url-crawler.test.ts",
    "src/agent/brief-planner/__tests__/brand-lookup.test.ts",
  ],
  "src/storage/keys.ts": ["src/storage/__tests__/keys.test.ts", "src/api/routes/__tests__/brand-logo.test.ts"],
  "src/api/routes/brief-planner.ts": ["src/api/routes/__tests__/brief-planner-brand.test.ts"],
  "src/shared/types/brief-plan.ts": [
    "src/modules/planner/__tests__/plan-round.test.ts",
    "src/modules/planner/__tests__/brief-plan-repository.db.test.ts",
  ],
  "src/agent/questions.ts": [
    "src/modules/planner/__tests__/anthropic-planner-model.test.ts",
    "src/agent/__tests__/questions.db.test.ts",
    "src/agent/__tests__/questions.test.ts",
    "src/agent/__tests__/live-turn-relay.test.ts",
    "src/agent/__tests__/live-turn-relay.db.test.ts",
  ],
  "src/agent/live-turn-relay.ts": [
    "src/agent/__tests__/live-turn-relay.test.ts",
    "src/agent/__tests__/live-turn-relay.db.test.ts",
  ],
  ".env.example": ["src/push/__tests__/web-push-config.test.ts"],
  // Issue #2206: the shared pool and the three MCP subprocess pools that size
  // themselves through it. Without these entries `--changed` refuses the diff
  // rather than selecting the tests that guard it.
  "src/db/pool.ts": [
    "src/db/__tests__/mcp-subprocess-pool-sizing.test.ts",
    "src/db/__tests__/pool-acquire-telemetry.db.test.ts",
  ],
  "src/tools/mcp-figma.ts": [
    "src/db/__tests__/mcp-subprocess-pool-sizing.test.ts",
    "src/tools/__tests__/mcp-figma.test.ts",
  ],
  "src/tools/mcp-templates-rag.ts": [
    "src/db/__tests__/mcp-subprocess-pool-sizing.test.ts",
    "src/tools/__tests__/mcp-templates-rag.test.ts",
  ],
  "src/tools/mcp-video-studio.ts": [
    "src/db/__tests__/mcp-subprocess-pool-sizing.test.ts",
    "src/tools/__tests__/mcp-video-studio.test.ts",
    "src/tools/__tests__/mcp-video-studio-canonical.test.ts",
    "src/tools/__tests__/required-tool-arguments-described.test.ts",
    "src/video-studio/__tests__/canonical-video-still-generating.db.test.ts",
    "src/tools/__tests__/mcp-video-studio-db.test.ts",
  ],
  "src/api/auth-cookies.ts": [
    "src/api/middleware/__tests__/auth.test.ts",
    "src/api/middleware/__tests__/session-refresh.db.test.ts",
  ],
  "src/api/middleware/auth.ts": [
    "src/api/middleware/__tests__/auth.test.ts",
    "src/api/middleware/__tests__/session-refresh.db.test.ts",
  ],
  "src/api/routes/gallery-cover-rerun.ts": [
    "src/api/routes/gallery-cover-rerun.test.ts",
    "src/gallery-covers/lifecycle.db.test.ts",
  ],
  "src/api/routes/gallery-wiring.ts": [
    "src/api/routes/gallery-cover-rerun.test.ts",
    "src/api/__tests__/trends-routes-mounted.test.ts",
  ],
  "src/api/lib/gallery-admin-media-edit.ts": [
    "src/api/lib/gallery-admin-media-edit.test.ts",
    "src/api/routes/gallery-upload.test.ts",
  ],
  "src/api/routes/gallery.ts": [
    "src/api/routes/gallery.test.ts",
    "src/api/routes/__tests__/gallery-review.db.test.ts",
    "src/gallery-covers/initial-admission.test.ts",
  ],
  "src/api/server-artifact-handlers.ts": ["src/api/__tests__/server-gallery-cover-artifact.test.ts"],
  "src/db/migrations/251-gallery-cover-renders.sql": [
    "src/gallery-covers/cleanup.db.test.ts",
    "src/gallery-covers/lifecycle.db.test.ts",
    "src/api/routes/__tests__/gallery-review.db.test.ts",
  ],
  "src/db/migrations/251-gallery-cover-renders.down.sql": [
    "src/gallery-covers/cleanup.db.test.ts",
    "src/gallery-covers/lifecycle.db.test.ts",
    "src/api/routes/__tests__/gallery-review.db.test.ts",
  ],
  "src/gallery-covers/lifecycle.ts": [
    "src/gallery-covers/lifecycle.test.ts",
    "src/gallery-covers/lifecycle.db.test.ts",
    "src/gallery-covers/worker.test.ts",
  ],
  "src/gallery-covers/cleanup.ts": ["src/gallery-covers/cleanup.db.test.ts"],
  "src/gallery-covers/capture.ts": [
    "src/gallery-covers/capture.test.ts",
    "src/gallery-covers/composition.visual.test.ts",
  ],
  "src/gallery-covers/composition.ts": [
    "src/gallery-covers/composition.test.ts",
    "src/gallery-covers/composition.visual.test.ts",
  ],
  "src/gallery-covers/initial-admission.ts": [
    "src/gallery-covers/initial-admission.test.ts",
    "src/api/routes/__tests__/gallery-review.db.test.ts",
  ],
  "src/gallery-covers/profile.ts": ["src/gallery-covers/profile.test.ts", "src/gallery-covers/worker.test.ts"],
  "src/gallery-covers/renderer.ts": ["src/gallery-covers/worker.test.ts"],
  "src/gallery-covers/runtime.ts": ["src/gallery-covers/worker.test.ts"],
  "src/gallery-covers/serving.ts": [
    "src/gallery-covers/serving.test.ts",
    "src/api/__tests__/server-gallery-cover-artifact.test.ts",
  ],
  "src/gallery-covers/storage.ts": [
    "src/gallery-covers/storage.test.ts",
    "src/gallery-covers/serving.test.ts",
    "src/gallery-covers/cleanup.db.test.ts",
    "src/gallery-covers/worker.test.ts",
  ],
  "src/gallery-covers/worker.ts": ["src/gallery-covers/worker.test.ts"],
  "src/gallery-covers/types.ts": [
    "src/gallery-covers/types.test.ts",
    "src/gallery-covers/lifecycle.test.ts",
    "src/gallery-covers/worker.test.ts",
  ],
  "src/storage/local-disk-driver.ts": [
    "src/storage/__tests__/local-disk-driver.test.ts",
    "src/storage/__tests__/spaces-driver.test.ts",
    "src/gallery-covers/serving.test.ts",
  ],
  "src/account-deletion/inventory.ts": ["src/account-deletion/inventory.test.ts"],
  "src/account-deletion/service.ts": ["src/account-deletion/mcp-user-oauth.db.test.ts"],
  "src/account-deletion/storage-cleanup.ts": ["src/account-deletion/storage-cleanup.db.test.ts"],
  "src/api/account-deletion-composition.ts": ["src/api/routes/__tests__/account-deletion.test.ts"],
  "src/api/routes/account-deletion.ts": ["src/api/routes/__tests__/account-deletion.test.ts"],
  "src/integrations/custom-proxy-team-flag.ts": ["src/db/migrations/307-team-custom-proxy-flag.test.ts"],
  "src/api/routes/team-settings.ts": [
    "src/api/routes/__tests__/team-settings.test.ts",
    "src/api/routes/__tests__/team-member-removal.db.test.ts",
  ],
  "src/api/routes/auth.ts": [
    "src/api/routes/__tests__/auth-password-reset.test.ts",
    "src/api/routes/__tests__/auth-register.test.ts",
  ],
  "src/api/routes/dev-login-as.ts": ["src/api/routes/__tests__/dev-login-as.test.ts"],
  "src/api/routes/guest-comments.ts": ["src/api/routes/__tests__/guest-comments.test.ts"],
  "src/api/routes/mcp-oauth.ts": ["src/api/routes/__tests__/mcp-oauth.test.ts"],
  "src/api/routes/session-comments.ts": ["src/api/routes/__tests__/session-comments.test.ts"],
  "src/api/routes/session-project.ts": ["src/api/routes/__tests__/session-project.db.test.ts"],
  "src/api/routes/user-avatar.ts": ["src/account-deletion/storage-cleanup.db.test.ts"],
  "src/api/routes/video-comments.ts": ["src/api/routes/__tests__/video-comments.test.ts"],
  "src/gallery-publish/external-media.ts": ["src/gallery-publish/__tests__/external-media.test.ts"],
  "src/gallery-publish/preflight.ts": ["src/gallery-publish/__tests__/preflight.test.ts"],
  "src/gallery-publish/freeze.ts": [
    "src/gallery-publish/__tests__/freeze.test.ts",
    "src/gallery-publish/__tests__/external-media.test.ts",
  ],
  "src/gallery-publish/delete.ts": ["src/gallery-publish/delete.test.ts"],
  "src/api/lib/studio-media-policy.ts": [
    "src/api/routes/__tests__/agent-comments.test.ts",
    "src/api/routes/__tests__/agent-question.test.ts",
    "src/api/routes/__tests__/comments-send-as-message.test.ts",
  ],
  "src/api/routes/agent-comments.ts": ["src/api/routes/__tests__/agent-comments.test.ts"],
  "src/api/routes/comments-send-as-message.ts": ["src/api/routes/__tests__/comments-send-as-message.test.ts"],
  "src/api/middleware/session-refresh.ts": [
    "src/api/middleware/__tests__/auth.test.ts",
    "src/api/middleware/__tests__/session-refresh.db.test.ts",
    "src/api/middleware/__tests__/session-refresh.test.ts",
  ],
  "src/api/routes/push-subscriptions.ts": ["src/api/routes/__tests__/push-subscriptions.test.ts"],
  "src/api/routes/push-wiring.ts": ["src/api/routes/__tests__/push-wiring.test.ts"],
  "src/api/routes/skills.ts": ["src/api/routes/__tests__/skills.test.ts"],
  "src/api/routes/skills-cover.ts": [
    "src/api/routes/__tests__/skills-cover.test.ts",
    "src/api/__tests__/server-route-skills-entries.test.ts",
  ],
  "src/api/routes/push-config.ts": ["src/api/routes/__tests__/push-config.test.ts"],
  "src/api/routes/task-notification-followers.ts": ["src/api/routes/__tests__/task-notification-followers.test.ts"],
  "src/api/routes/task-pins.ts": ["src/api/routes/__tests__/task-pins.test.ts"],
  "src/tasks/chat-pins.ts": ["src/api/routes/__tests__/task-pins.test.ts"],
  "src/api/routes/task-delete.ts": [
    "src/api/routes/__tests__/tasks-delete.test.ts",
    "src/api/routes/__tests__/tasks-delete.db.test.ts",
  ],
  "src/api/routes/task-delete-runtime-lifecycle.ts": [
    "src/api/routes/__tests__/task-delete-runtime-lifecycle.test.ts",
    "src/api/routes/__tests__/tasks-delete.test.ts",
  ],
  "src/api/routes/agent-interrupt.ts": [
    "src/api/routes/__tests__/agent-v2-routes.test.ts",
    "src/api/routes/__tests__/agent-task-move.db.test.ts",
  ],
  "src/api/routes/agent-task-move.ts": ["src/api/routes/__tests__/agent-task-move.db.test.ts"],
  "src/api/task-home-column.ts": [
    "src/api/__tests__/task-home-column.test.ts",
    "src/api/routes/__tests__/agent-task-move.db.test.ts",
  ],
  "src/api/routes/figma-oauth.ts": ["src/monitoring/__tests__/sentry-credential-scrub.test.ts"],
  "src/api/routes/tasks.ts": [
    "src/api/routes/__tests__/tasks-list.test.ts",
    "src/api/routes/__tests__/tasks-create.test.ts",
    "src/api/routes/__tests__/tasks-create.db.test.ts",
  ],
  "src/db/migrations/475-talent-brief-marketplace-draft.sql": [
    "src/db/migrations/475-talent-brief-marketplace-draft.test.ts",
  ],
  "src/db/migrations/475-talent-brief-marketplace-draft.down.sql": [
    "src/db/migrations/475-talent-brief-marketplace-draft.test.ts",
  ],
  "src/db/migrations/477-talent-planner-brief.sql": ["src/db/migrations/477-talent-planner-brief.test.ts"],
  "src/db/migrations/477-talent-planner-brief.down.sql": ["src/db/migrations/477-talent-planner-brief.test.ts"],
  "src/marketplace/brief-turn-context.ts": ["src/queue/__tests__/agent-worker-brief-circuit.test.ts"],
  "src/marketplace/config.ts": ["src/marketplace/__tests__/talent-task-view.db.test.ts"],
  "src/marketplace/home-projection.ts": ["src/api/routes/__tests__/agent-task-move.db.test.ts"],
  "src/marketplace/talent-task-view.ts": ["src/marketplace/__tests__/talent-task-view.db.test.ts"],
  "src/marketplace/source-guard.ts": ["src/scheduling/__tests__/scheduling-service.test.ts"],
  "src/billing/turn-payer-team.ts": [
    "src/db/migrations/405-marketplace-talent-access-sender-pays.test.ts",
    "src/db/migrations/423-designer-pays-own-team.test.ts",
    "src/db/migrations/428-admin-pays-own-team.test.ts",
  ],
  "src/db/migrations/423-designer-pays-own-team.sql": ["src/db/migrations/423-designer-pays-own-team.test.ts"],
  "src/db/migrations/423-designer-pays-own-team.down.sql": ["src/db/migrations/423-designer-pays-own-team.test.ts"],
  "src/db/migrations/428-admin-pays-own-team.sql": ["src/db/migrations/428-admin-pays-own-team.test.ts"],
  "src/db/migrations/428-admin-pays-own-team.down.sql": ["src/db/migrations/428-admin-pays-own-team.test.ts"],
  "src/db/migrations/429-project-payer-team.sql": ["src/db/migrations/429-project-payer-team.test.ts"],
  "src/db/migrations/429-project-payer-team.down.sql": ["src/db/migrations/429-project-payer-team.test.ts"],
  "src/api/routes/agent-audio-transcription.ts": ["src/api/routes/__tests__/agent-audio-transcription.test.ts"],
  "src/api/middleware/project-access.ts": ["src/api/middleware/__tests__/project-access.test.ts"],
  "src/db/migrations/255-marketplace-integration.sql": ["src/db/migrations/255-marketplace-integration.test.ts"],
  "src/db/migrations/255-marketplace-integration.down.sql": ["src/db/migrations/255-marketplace-integration.test.ts"],
  "src/api/task-db.ts": [
    "src/api/__tests__/task-db.test.ts",
    "src/api/routes/__tests__/tasks-list.test.ts",
    "src/api/routes/__tests__/tasks-create.db.test.ts",
    "src/marketplace/__tests__/talent-task-view.db.test.ts",
  ],
  "src/api/sandbox-broker-deps.ts": ["src/api/__tests__/sandbox-broker-deps.test.ts"],
  "src/api/server-route-entries.ts": [
    "src/api/routes/gallery-cover-rerun.test.ts",
    "src/api/routes/__tests__/account-deletion.test.ts",
    "src/api/routes/__tests__/push-config.test.ts",
    "src/api/routes/__tests__/push-subscriptions.test.ts",
    "src/api/routes/__tests__/push-wiring.test.ts",
    "src/api/routes/__tests__/task-notification-followers.test.ts",
  ],
  "src/api/server-route-video-studio-entries.ts": ["src/api/routes/__tests__/video-studio.mount.test.ts"],
  "src/api/server-route-mcp-entries.ts": ["src/api/routes/__tests__/mcp-custom-servers.test.ts"],
  "src/api/server-route-account-safety-entries.ts": [
    "src/api/server-route-account-safety-entries.test.ts",
    "src/api/routes/__tests__/user-blocks.test.ts",
  ],
  "src/api/malformed-request-url.ts": ["src/api/__tests__/malformed-request-url.test.ts"],
  "src/api/server.ts": [
    "src/api/server-route-connect-entries.test.ts",
    "src/api/server-route-account-safety-entries.test.ts",
    "src/api/__tests__/malformed-request-url.test.ts",
    "src/api/routes/gallery-cover-rerun.test.ts",
    "src/api/__tests__/server-v2-cutover.test.ts",
    "src/api/routes/__tests__/account-deletion.test.ts",
    "src/api/routes/__tests__/push-config.test.ts",
    "src/api/routes/__tests__/push-subscriptions.test.ts",
    "src/api/routes/__tests__/push-wiring.test.ts",
    "src/api/routes/__tests__/task-notification-followers.test.ts",
    "src/sandbox/__tests__/site-management-proxy.test.ts",
    "src/sandbox/__tests__/browse-proxy.test.ts",
    "src/sandbox/__tests__/host-broker-live-events.test.ts",
  ],
  "src/api/server-listen.ts": [
    "src/api/__tests__/server-v2-cutover.test.ts",
    "src/sandbox/__tests__/browse-proxy.test.ts",
    "src/sandbox/__tests__/host-broker-live-events.test.ts",
  ],
  "src/api/server-task-notification-handlers.ts": [
    "src/api/routes/__tests__/task-notification-followers.test.ts",
    "src/api/routes/__tests__/task-pins.test.ts",
    "src/api/routes/__tests__/task-read-receipts.test.ts",
  ],
  "src/agent/instant-read.ts": ["src/agent/__tests__/instant-read.test.ts"],
  "src/agent/preflight-question.ts": [
    "src/agent/__tests__/preflight-question.test.ts",
    "src/api/routes/__tests__/agent-question.test.ts",
  ],
  "src/agent/artifact-finalization.ts": ["src/agent/__tests__/artifact-finalization.test.ts"],
  "src/agent/finalized-workspace-side-effects.ts": ["src/agent/__tests__/finalized-workspace-side-effects.test.ts"],
  "src/agent/turn-settlement-notice.ts": [
    "src/agent/__tests__/turn-settlement-notice.test.ts",
    "src/agent/__tests__/turn-settlement-notice-parity.test.ts",
    "src/agent/__tests__/task-conversation-settlement.db.test.ts",
  ],
  "src/agent/turn-touched-files.ts": ["src/agent/__tests__/turn-touched-files.test.ts"],
  "src/agent/workspace.ts": [
    "src/agent/__tests__/project-ignore-admission.test.ts",
    "src/agent/__tests__/project-ignore-durability.db.test.ts",
    "src/agent/__tests__/workspace-skill-files.test.ts",
    "src/agent/__tests__/workspace.test.ts",
    "src/agent/__tests__/duplicate-task.test.ts",
    "src/agent/__tests__/turn-touched-files.test.ts",
    "src/agent/__tests__/workspace-sync.test.ts",
    "src/sandbox/__tests__/file-bridge.test.ts",
  ],
  "src/agent/directory-fd.ts": [
    "src/agent/__tests__/directory-fd.test.ts",
    "src/agent/__tests__/workspace.test.ts",
    // createDirectoryChildExclusiveFd is proven through the host credential root.
    "src/agent/provider-auth/__tests__/materializer.test.ts",
  ],
  "src/agent/duplicate-task.ts": [
    "src/agent/__tests__/duplicate-task.test.ts",
    "src/agent/__tests__/project-ignore-admission.test.ts",
  ],
  "src/agent/checkpoints.ts": ["src/agent/__tests__/checkpoints.test.ts", "src/agent/__tests__/duplicate-task.test.ts"],
  "src/agent/workspace-ignore-rules.ts": [
    "src/agent/__tests__/workspace-ignore-rules.test.ts",
    "src/agent/__tests__/project-ignore-admission.test.ts",
    "src/agent/__tests__/project-ignore-durability.db.test.ts",
    "src/sandbox/__tests__/workspace-bridge-project-ignore.test.ts",
    "src/sandbox/__tests__/workspace-pull-archive-script.test.ts",
  ],
  "src/agent/dev-server-config.ts": [
    "src/agent/__tests__/workspace-ignore-rules.test.ts",
    "src/agent/__tests__/dev-server-config.test.ts",
  ],
  "src/agent/workspace-settlement-receipt.ts": [
    "src/agent/__tests__/turn-settlement-notice.test.ts",
    "src/agent/__tests__/workspace-settlement-receipt.test.ts",
    "src/queue/__tests__/turn-settlement-store.db.test.ts",
  ],
  "src/agent/workspace-settlement-receipt-codec.ts": [
    "src/agent/__tests__/workspace-settlement-receipt.test.ts",
    "src/queue/__tests__/turn-settlement-store.db.test.ts",
  ],
  "src/agent/workspace-sync.ts": [
    "src/agent/__tests__/project-ignore-durability.db.test.ts",
    "src/agent/__tests__/workspace-sync.test.ts",
    "src/agent/__tests__/workspace-sync-matrix.test.ts",
    "src/agent/__tests__/workspace-sync-user-operation-contract.test.ts",
    "src/sandbox/__tests__/concurrent-save-bridge.db.test.ts",
  ],
  "src/agent/workspace-sync-publish.ts": [
    "src/agent/__tests__/workspace-sync.test.ts",
    "src/agent/capabilities/__tests__/site-management-tool.test.ts",
    "src/api/lib/__tests__/site-auto-publish.test.ts",
  ],
  "src/agent/site-publish-failure-observability.ts": [
    "src/agent/__tests__/site-publish-failure-observability.test.ts",
    "src/agent/__tests__/workspace-sync.test.ts",
  ],
  "src/shared/source-comments.ts": ["src/shared/__tests__/source-comments.test.ts"],
  "src/agent/agent-call/workspace-isolation.ts": [
    "src/agent/agent-call/__tests__/workspace-isolation.test.ts",
    "src/agent/run-agent/__tests__/turn-host.test.ts",
    "src/agent/run-agent/__tests__/shared-tree-changes.test.ts",
  ],
  "src/agent/agent-filesystem-policy-builder.ts": [
    "src/agent/__tests__/agent-filesystem-policy-builder.test.ts",
    "src/agent/run-agent/__tests__/shared-tree-child-authority.test.ts",
  ],
  "src/runtime/runner-bootstrap.ts": ["src/agent/run-agent/__tests__/turn-host.test.ts"],
  "src/runtime/runner-filesystem-policy.ts": ["src/agent/run-agent/__tests__/shared-tree-child-authority.test.ts"],
  "src/sandbox/task-sandbox-idle-eligibility.ts": ["src/sandbox/__tests__/task-sandbox-idle-eligibility.test.ts"],
  "src/sandbox/project-drive-access.ts": [
    "src/sandbox/__tests__/project-drive-access.test.ts",
    "src/queue/__tests__/agent-worker-project-vm-restart.test.ts",
  ],
  "src/sandbox/host-tree-reseed.ts": ["src/sandbox/__tests__/host-tree-reseed.test.ts"],
  "src/agent/artifacts-gc.ts": ["src/agent/__tests__/artifacts-gc.test.ts"],
  "src/agent/workspace-platform-files.ts": [
    "src/agent/__tests__/workspace-platform-files.test.ts",
    "src/agent/__tests__/artifacts-gc.test.ts",
  ],
  "src/queue/turn-project-drive.ts": ["src/queue/__tests__/turn-project-drive.test.ts"],
  "src/queue/__tests__/memory-files-mirror-store.ts": [
    "src/queue/__tests__/turn-workspace-export.test.ts",
    "src/queue/__tests__/turn-project-drive.test.ts",
  ],
  "src/queue/sandbox-workspace-seed.ts": ["src/queue/__tests__/sandbox-workspace-seed.test.ts"],
  "src/queue/turn-filesystem-policy.ts": [
    "src/queue/__tests__/turn-filesystem-policy.test.ts",
    "src/agent/__tests__/agent-filesystem-policy-builder.test.ts",
  ],
  "src/api/routes/gallery-workspace-import.ts": ["src/api/routes/__tests__/gallery-drive-import.test.ts"],
  "src/api/routes/agent-dev-server-project-preview.ts": [
    "src/api/routes/__tests__/agent-dev-server-project-preview.test.ts",
  ],
  "src/sandbox/__tests__/fake-project-drive-access.ts": ["src/sandbox/__tests__/project-drive-access.test.ts"],
  "src/sandbox/proxy/project-file-stream.ts": ["src/sandbox/__tests__/project-file-stream.test.ts"],
  "src/project-files/__tests__/drive-write-probe.ts": [
    "src/api/lib/__tests__/workspace-chat-attachment-projection.test.ts",
    "src/api/routes/__tests__/design-md-drive-write.test.ts",
    "src/project-files/__tests__/canonical-project-workspace-write.db.test.ts",
  ],
  "src/events/project-event-bus.ts": ["src/events/__tests__/project-event-bus.test.ts"],
  "src/project-files/drive-write-through.ts": ["src/project-files/__tests__/drive-write-through.test.ts"],
  "src/api/routes/design-md-write.ts": ["src/api/routes/__tests__/design-md-drive-write.test.ts"],
  "src/api/routes/design-md.ts": ["src/api/routes/__tests__/design-md.test.ts"],
  "src/api/routes/folders.ts": ["src/api/routes/__tests__/folders.test.ts"],
  "src/figma/fig-extract-service.ts": ["src/figma/__tests__/fig-extract-service-drive.test.ts"],
  "src/project-files/agent-project-file-organize.ts": [
    "src/project-files/__tests__/agent-project-file-organize.test.ts",
    "src/project-files/__tests__/agent-organize-name-taken.db.test.ts",
    "src/sandbox/__tests__/project-files-proxy.test.ts",
  ],
  "src/project-files/move-with-mirror.ts": [
    "src/project-files/__tests__/drive-folder-and-move.db.test.ts",
    "src/project-files/__tests__/agent-organize-name-taken.db.test.ts",
  ],
  "src/project-files/project-item-name-taken.ts": ["src/project-files/__tests__/agent-organize-name-taken.db.test.ts"],
  "src/queue/crawl-worker.ts": ["src/queue/__tests__/crawl-worker.test.ts"],
  "src/sandbox/proxy/project-files.ts": [
    "src/sandbox/proxy/__tests__/broker-request-log.test.ts",
    "src/sandbox/__tests__/project-files-proxy.test.ts",
    "src/sandbox/proxy/__tests__/project-files-compensate.test.ts",
    "src/sandbox/__tests__/project-file-stream.test.ts",
  ],
  "src/video-studio/export-files-sync.ts": ["src/video-studio/__tests__/export-files-sync.test.ts"],
  "src/project-files/drive-stored-file-fetch.ts": [
    "src/project-files/__tests__/drive-stored-file-fetch.test.ts",
    "src/project-files/__tests__/drive-write-through.test.ts",
  ],
  "src/project-files/drive-file-mutation.ts": ["src/project-files/__tests__/drive-file-mutation.test.ts"],
  "src/sandbox/drive-runtime-config.ts": ["src/sandbox/__tests__/drive-runtime-config.test.ts"],
  "src/sandbox/drive-mirror-bootstrap.ts": ["src/sandbox/__tests__/drive-mirror-bootstrap.test.ts"],
  "src/queue/turn-workspace-export.ts": ["src/queue/__tests__/turn-workspace-export.test.ts"],
  "src/project-files/drive-mirror-files-store.ts": ["src/project-files/__tests__/drive-mirror-files-store.db.test.ts"],
  "src/sandbox/project-preview-relaunch.ts": ["src/sandbox/__tests__/project-preview-relaunch.test.ts"],
  "src/sandbox/project-drive-git.ts": ["src/sandbox/__tests__/project-drive-git.test.ts"],
  "src/sandbox/backends/vercel-chat-principal.ts": [
    "src/agent/run-agent/__tests__/shared-tree-child-authority.test.ts",
  ],
  "src/sandbox/vercel-chat-evict.ts": ["src/api/routes/__tests__/tasks-delete.test.ts"],
  "src/api/lib/evict-removed-member-chats.ts": ["src/api/lib/__tests__/evict-removed-member-chats.test.ts"],
  "src/queue/turn-provider-process-scope.ts": ["src/queue/__tests__/turn-provider-process-scope.test.ts"],
  "src/sandbox/timeout-deadline.ts": ["src/sandbox/__tests__/timeout-deadline.test.ts"],
  "src/sandbox/timeout-heartbeat.ts": ["src/sandbox/__tests__/timeout-heartbeat.test.ts"],
  "src/agent/loop.ts": [
    "src/agent/__tests__/loop.test.ts",
    "src/agent/__tests__/loop-prompt.test.ts",
    "src/agent/__tests__/loop-next-turn-question-close.test.ts",
    "src/agent/__tests__/loop-runtime-provenance.test.ts",
    "src/agent/__tests__/loop-git-credential-redaction.test.ts",
    "src/agent/__tests__/loop-keychain.test.ts",
  ],
  "src/agent/next-turn-question-close.ts": [
    "src/agent/__tests__/next-turn-question-close.test.ts",
    "src/agent/__tests__/loop-next-turn-question-close.test.ts",
  ],
  "src/shared/turn-secret-mask.ts": [
    "src/shared/__tests__/turn-secret-mask.test.ts",
    "src/agent/__tests__/loop-keychain.test.ts",
    "src/agent/__tests__/loop-git-credential-redaction.test.ts",
    "src/monitoring/__tests__/sentry-turn-secret-scrub.test.ts",
  ],
  "src/queue/turn-keychain.ts": [
    "src/queue/__tests__/turn-keychain.test.ts",
    "src/agent/__tests__/workspace-prompt-keychain.test.ts",
  ],
  "src/queue/turn-sealed-policy.ts": ["src/api/routes/__tests__/keychain.test.ts"],
  "src/agent/providers/keychain-underlay.ts": ["src/agent/providers/__tests__/git-credential-env-parity.test.ts"],
  "src/agent/compaction/continuity-projection.ts": ["src/agent/compaction/__tests__/continuity-projection.test.ts"],
  "src/shared/redact-known-secret-forms.ts": [
    "src/shared/__tests__/redact-known-secret-forms.test.ts",
    "src/agent/provider-auth/__tests__/failure-classifier.test.ts",
    "src/agent/__tests__/loop-git-credential-redaction.test.ts",
  ],
  "src/agent/agent-call/fusion-synthesis.ts": ["src/agent/agent-call/__tests__/fusion-synthesis.test.ts"],
  "src/agent/event-registry.ts": ["src/agent/__tests__/event-registry.test.ts", "src/agent/__tests__/loop.test.ts"],
  "src/agent/provider-auth/codex-account-lock.ts": ["src/agent/provider-auth/__tests__/codex-lock.test.ts"],
  "src/agent/provider-auth/errors.ts": [
    "src/agent/provider-auth/__tests__/runtime.test.ts",
    "src/queue/__tests__/provider-auth-containment.test.ts",
  ],
  "src/agent/provider-auth/host-auth-directory.ts": ["src/agent/provider-auth/__tests__/materializer.test.ts"],
  "src/agent/provider-auth/metrics.ts": ["src/agent/provider-auth/__tests__/metrics.test.ts"],
  "src/agent/provider-auth/provider-credential-materializer.ts": [
    "src/agent/provider-auth/__tests__/materializer.test.ts",
    "src/agent/provider-auth/__tests__/personal-resume.test.ts",
  ],
  "src/agent/providers/codex/personal-sessions.ts": [
    "src/agent/providers/codex/__tests__/personal-sessions.test.ts",
    "src/agent/provider-auth/__tests__/personal-resume.test.ts",
    "src/agent/providers/codex/__tests__/sandbox-e2e.test.ts",
  ],
  "src/agent/providers/provider-state-paths.ts": [
    "src/agent/providers/__tests__/provider-state-paths.test.ts",
    "src/agent/provider-auth/__tests__/personal-resume.test.ts",
  ],
  "src/agent/provider-auth/runtime-store.ts": [
    "src/agent/provider-auth/__tests__/runtime-store.test.ts",
    "src/agent/provider-auth/__tests__/runtime-store-materialization-kinds.db.test.ts",
  ],
  "src/agent/provider-auth/runtime.ts": ["src/agent/provider-auth/__tests__/runtime.test.ts"],
  "src/agent/provider-auth/selection.ts": [
    "src/agent/provider-auth/__tests__/selection.test.ts",
    "src/queue/__tests__/provider-auth-order-gate.db.test.ts",
  ],
  "src/agent/provider-auth/staging-fake-provider.ts": ["src/agent/provider-auth/__tests__/provider-env.test.ts"],
  "src/api/provider-subscription-composition.ts": ["src/api/routes/__tests__/provider-subscription-accounts.test.ts"],
  "src/api/routes/provider-subscription-accounts.ts": [
    "src/api/routes/__tests__/provider-subscription-accounts.test.ts",
    "src/queue/__tests__/provider-auth-order-gate.db.test.ts",
  ],
  "src/agent/model-capabilities/team-model-allowlist.ts": [
    "src/agent/model-capabilities/__tests__/team-model-allowlist.test.ts",
    "src/api/routes/__tests__/provider-subscription-accounts.test.ts",
  ],
  "src/db/migrations/244-remove-provider-cleanup-failure-state.sql": [
    "src/db/migrations/244-remove-provider-cleanup-failure-state.test.ts",
  ],
  "src/db/migrations/244-remove-provider-cleanup-failure-state.down.sql": [
    "src/db/migrations/244-remove-provider-cleanup-failure-state.test.ts",
  ],
  "src/db/migrations/136-rag-template-calls-drop-runs-fk.sql": [
    "src/db/migrations/136-rag-template-calls-drop-runs-fk.test.ts",
  ],
  "src/db/migrations/136-rag-template-calls-drop-runs-fk.down.sql": [
    "src/db/migrations/136-rag-template-calls-drop-runs-fk.test.ts",
  ],
  "src/db/migrations/063-template-embeddings.sql": ["src/db/migrations/136-rag-template-calls-drop-runs-fk.test.ts"],
  "src/db/migrations/185-agent-session-provider-health.sql": [
    "src/db/migrations/185-agent-session-provider-health.test.ts",
  ],
  "src/db/migrations/185-agent-session-provider-health.down.sql": [
    "src/db/migrations/185-agent-session-provider-health.test.ts",
  ],
  "src/db/migrations/249-tasks-engine.sql": ["src/db/migrations/249-tasks-engine.test.ts"],
  "src/db/migrations/249-tasks-engine.down.sql": ["src/db/migrations/249-tasks-engine.test.ts"],
  "src/integrations/claude-usage-snapshot.ts": [
    "src/integrations/__tests__/claude-usage-snapshot.test.ts",
    "src/integrations/__tests__/provider-remaining-usage.test.ts",
  ],
  "src/integrations/codex-device-auth.ts": ["src/integrations/codex-device-auth.test.ts"],
  "src/integrations/codex-rate-limits.ts": ["src/integrations/__tests__/codex-rate-limits.test.ts"],
  "src/integrations/provider-device-flow.ts": [
    "src/integrations/provider-device-flow.test.ts",
    "src/integrations/provider-device-flow.integration.test.ts",
  ],
  "src/integrations/provider-remaining-usage.ts": ["src/integrations/__tests__/provider-remaining-usage.test.ts"],
  "src/integrations/provider-subscription-store.ts": [
    "src/integrations/provider-subscription-store.test.ts",
    "src/integrations/provider-subscription-store.integration.test.ts",
  ],
  "src/agent/providers/agent-env.ts": [
    "src/agent/providers/__tests__/agent-env.test.ts",
    "src/shared/__tests__/keychain-name.test.ts",
  ],
  "src/agent/providers/cli-turn.ts": [
    "src/agent/providers/__tests__/cli-turn.test.ts",
    "src/agent/providers/codex/__tests__/sandbox-cli-turn.test.ts",
    "src/agent/providers/opencode/__tests__/sandbox-cli-turn.test.ts",
  ],
  "src/agent/providers/host-process-lifecycle.ts": [
    "src/agent/providers/__tests__/host-process-lifecycle.test.ts",
    "src/agent/providers/opencode/__tests__/adapter.test.ts",
  ],
  "src/agent/providers/claude/adapter.ts": ["src/agent/providers/claude/__tests__/sandbox-agents-launch.test.ts"],
  "src/agent/providers/claude/event-mapper.ts": ["src/agent/providers/claude/__tests__/event-mapper.test.ts"],
  "src/agent/providers/claude/usage-windows.ts": [
    "src/agent/providers/claude/__tests__/usage-windows.test.ts",
    "src/agent/providers/claude/__tests__/event-mapper.test.ts",
  ],
  "src/agent/providers/claude/tool-allowlist.ts": ["src/agent/providers/claude/__tests__/tool-allowlist.test.ts"],
  "src/agent/providers/codex/adapter.ts": [
    "src/agent/providers/codex/__tests__/adapter.test.ts",
    "src/agent/providers/codex/__tests__/sandbox-cli-turn.test.ts",
    "src/agent/providers/codex/__tests__/sandbox-e2e.test.ts",
  ],
  "src/agent/providers/codex/cli-stdout-lines.ts": [
    "src/agent/providers/codex/__tests__/cli-stdout-lines.test.ts",
    "src/agent/providers/codex/__tests__/thin-stream-parser.test.ts",
  ],
  "src/agent/providers/codex/cli-terminal-state.ts": [
    "src/agent/providers/codex/__tests__/cli-terminal-state.test.ts",
    "src/agent/providers/codex/__tests__/thin-stream-parser.test.ts",
  ],
  "src/agent/providers/codex/event-mapper.ts": [
    "src/agent/providers/codex/__tests__/event-mapper.test.ts",
    "src/agent/providers/codex/__tests__/thin-stream-parser.test.ts",
    "src/agent/__tests__/loop-provider-retry-notice.test.ts",
  ],
  "src/runtime/agent-filesystem-policy.ts": [
    "src/runtime/__tests__/agent-filesystem-confinement-availability.test.ts",
    "src/runtime/__tests__/agent-filesystem-policy.test.ts",
  ],
  // Both reason vocabularies reach a user as transcript prose through a copy
  // map the UI mirrors by hand, so growing either one has to re-run the parity
  // guard or the new value ships as raw snake_case on the turn it explains.
  "src/agent/providers/cursor/routing.ts": ["src/agent/model-capabilities/__tests__/resolve-route.test.ts"],
  "src/agent/providers/sandbox-mcp.ts": ["src/agent/__tests__/loop-prompt.test.ts"],
  "src/agent/capabilities/runtime-config.ts": ["src/agent/subagents/__tests__/specialist-delivery.test.ts"],
  "src/agent/capabilities/agents/motion-designer.yaml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/code-builder.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/web-app-builder.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/data-analyst.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/designer.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/workspace-reviewer.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/copywriter.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/design-director.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/doc-writer.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/file-organizer.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/image-generator.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/presenter.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/researcher.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  ".codex/agents/revision-editor.toml": ["src/agent/subagents/__tests__/round-trip.test.ts"],
  "src/agent/subagents/generate-codex.ts": [
    "src/agent/subagents/__tests__/round-trip.test.ts",
    "src/agent/subagents/__tests__/specialist-delivery.test.ts",
    "src/agent/capabilities/__tests__/skill-paths-resolve-from-cwd.test.ts",
  ],
  "src/agent/subagents/bootstrap.ts": [
    "src/agent/subagents/__tests__/round-trip.test.ts",
    "src/agent/subagents/__tests__/specialist-delivery.test.ts",
  ],
  "src/agent/subagents/cursor-specialist-roster.ts": ["src/agent/subagents/__tests__/specialist-delivery.test.ts"],
  "src/agent/subagents/provider-formats.md": ["src/agent/subagents/__tests__/specialist-delivery.test.ts"],
  "src/agent/capabilities/provider-skill-paths.ts": [
    "src/agent/capabilities/__tests__/skill-paths-resolve-from-cwd.test.ts",
    "src/agent/__tests__/workspace-prompt.test.ts",
    "src/sandbox/__tests__/capabilities-seed.test.ts",
  ],
  "src/agent/stop-own-process-rule.ts": [
    "src/agent/__tests__/workspace-prompt.test.ts",
    "src/agent/agent-call/__tests__/fusion-synthesis.test.ts",
    "src/agent/subagents/__tests__/round-trip.test.ts",
  ],
  "src/agent/capabilities/site-management-broker-contract.ts": [
    "src/sandbox/__tests__/site-management-proxy.test.ts",
    "src/agent/capabilities/__tests__/site-management-tool.test.ts",
    "src/tools/__tests__/required-tool-arguments-described.test.ts",
  ],
  // The shared model-id literals the catalog, the compaction trigger and the
  // OpenCode adapter all read. A change here moves what those three agree on.
  "src/agent/model-ids.ts": [
    "src/agent/model-capabilities/__tests__/catalog.test.ts",
    "src/agent/__tests__/turn-start.test.ts",
    "src/agent/compaction/__tests__/auto-compact-trigger.test.ts",
  ],
  "src/agent/model-capabilities/types.ts": [
    "src/agent/model-capabilities/__tests__/catalog.test.ts",
    "src/agent/model-capabilities/__tests__/resolve-route.test.ts",
  ],
  // The catalog is the shared root: every other contract module and the live
  // router read from it, so a row edit has to re-run all of them. The accepted
  // model set the provider boundary enforces is projected from these rows, so
  // its literal pin in turn-start.test.ts belongs here too.
  "src/agent/model-capabilities/catalog.ts": [
    "src/agent/model-capabilities/__tests__/catalog.test.ts",
    "src/agent/model-capabilities/__tests__/evidence.test.ts",
    "src/agent/model-capabilities/__tests__/inventory-drift.test.ts",
    "src/agent/model-capabilities/__tests__/resolve-route.test.ts",
    "src/agent/model-capabilities/__tests__/ui-catalog.test.ts",
    "src/agent/__tests__/turn-start.test.ts",
    "src/scheduling/__tests__/model-config.test.ts",
    "src/agent/provider-auth/__tests__/model-toggles.test.ts",
  ],
  // turn-start owns the accepted-model projection every Studio-visible
  // selection passes through: the chat route, the scheduler, model toggles,
  // and the Cursor-first router's post-route validation.
  "src/agent/turn-start.ts": [
    "src/agent/__tests__/turn-start.test.ts",
    "src/agent/model-capabilities/__tests__/catalog.test.ts",
    "src/scheduling/__tests__/model-config.test.ts",
    "src/agent/provider-auth/__tests__/model-toggles.test.ts",
    "src/agent/compaction/__tests__/auto-compact-trigger.test.ts",
  ],
  "src/scheduling/recurrence.ts": [
    "src/scheduling/__tests__/recurrence.test.ts",
    "src/scheduling/__tests__/scheduling-service.test.ts",
  ],
  "src/sandbox/proxy/studio-tools.ts": [
    "src/sandbox/proxy/__tests__/broker-request-log.test.ts",
    "src/sandbox/proxy/__tests__/studio-tools-runtime-token.test.ts",
    "src/sandbox/proxy/__tests__/studio-tools-agents.test.ts",
  ],
  "src/sandbox/proxy/run-agent-wait-resume.ts": [
    "src/sandbox/proxy/__tests__/run-agent-wait-resume.test.ts",
    "src/sandbox/proxy/__tests__/studio-tools-agents.test.ts",
    "src/api/__tests__/server-listen-idle.test.ts",
  ],
  "src/api/sandbox-tool-broker-routes.ts": [
    "src/sandbox/__tests__/site-management-proxy.test.ts",
    "src/sandbox/proxy/__tests__/broker-request-log.test.ts",
  ],
  "src/agent/mounted-mcp-server-keys.ts": ["src/agent/__tests__/mounted-mcp-server-keys.test.ts"],
  "src/agent/capabilities/suggest-custom-app.ts": ["src/agent/capabilities/__tests__/suggest-custom-app.test.ts"],
  "src/agent/capabilities/question-tool.ts": [
    "src/agent/capabilities/__tests__/suggest-custom-app.test.ts",
    "src/api/routes/__tests__/agent-question.db.test.ts",
    "src/agent/__tests__/questions.test.ts",
  ],
  "src/agent/providers/remote-mcp-bridge.ts": ["src/agent/providers/codex/__tests__/adapter.test.ts"],
  "src/scheduling/scheduling-service.ts": [
    "src/scheduling/__tests__/scheduling-service.test.ts",
    "src/scheduling/__tests__/recurrence.test.ts",
    "src/scheduler/__tests__/schedule-apps-editor.db.test.ts",
  ],
  "src/agent/model-capabilities/revalidate.ts": [
    "src/agent/model-capabilities/__tests__/revalidate.test.ts",
    "src/scheduling/__tests__/scheduling-service.test.ts",
    "src/agent/model-capabilities/__tests__/evidence-refusal.test.ts",
  ],
  "src/agent/route-facts.ts": [
    "src/agent/__tests__/route-facts.test.ts",
    "src/agent/model-capabilities/__tests__/revalidate.test.ts",
    "src/scheduling/__tests__/scheduling-service.test.ts",
  ],
  "src/agent/model-capabilities/evidence.ts": [
    "src/agent/model-capabilities/__tests__/evidence.test.ts",
    "src/agent/model-capabilities/__tests__/evidence-refusal.test.ts",
    "src/agent/model-capabilities/__tests__/inventory-drift.test.ts",
    "src/agent/model-capabilities/__tests__/resolve-route.test.ts",
  ],
  "src/agent/model-capabilities/resolve-route.ts": ["src/agent/model-capabilities/__tests__/resolve-route.test.ts"],
  "src/agent/model-capabilities/ui-catalog.ts": ["src/agent/model-capabilities/__tests__/ui-catalog.test.ts"],
  "src/agent/model-capabilities/generate-ui-catalog.ts": ["src/agent/model-capabilities/__tests__/ui-catalog.test.ts"],
  "src/agent/model-capabilities/inventory-drift.ts": ["src/agent/model-capabilities/__tests__/inventory-drift.test.ts"],
  "src/agent/model-capabilities/check-inventory.ts": ["src/agent/model-capabilities/__tests__/inventory-drift.test.ts"],
  "src/agent/capabilities/schedule-tool.ts": [
    "src/scheduling/__tests__/schedule-provider-vocabulary.test.ts",
    "src/scheduling/__tests__/recurrence.test.ts",
  ],
  "src/tools/mcp-schedule.ts": [
    "src/scheduling/__tests__/schedule-provider-vocabulary.test.ts",
    "src/scheduling/__tests__/recurrence.test.ts",
  ],
  "src/agent/model-capabilities/refusal-copy.ts": [
    "src/agent/model-capabilities/__tests__/refusal-copy.test.ts",
    "src/queue/__tests__/agent-turn-failure-cause-route-refusal.test.ts",
  ],
  "src/agent/model-capabilities/admission.ts": [
    "src/agent/model-capabilities/__tests__/admission.test.ts",
    "src/scheduling/__tests__/model-config.test.ts",
  ],
  "src/agent/model-capabilities/persistence.ts": ["src/agent/model-capabilities/__tests__/persistence.test.ts"],
  // Schedule model/effort normalization reads the catalog's fixed policy, so it
  // has to re-run against both its own suite and the contract's.
  "src/scheduling/model-config.ts": [
    "src/scheduling/__tests__/model-config.test.ts",
    "src/scheduling/__tests__/scheduling-service.test.ts",
    "src/agent/model-capabilities/__tests__/catalog.test.ts",
    "src/api/routes/__tests__/scheduled-runs.test.ts",
    "src/scheduling/__tests__/schedule-provider-vocabulary.test.ts",
  ],
  // The schedule route parses its provider through model-config, so a change on
  // either side has to satisfy both — this pairing is what kept the route's own
  // provider list from drifting away from the scheduling boundary again.
  "src/api/routes/scheduled-runs.ts": [
    "src/api/routes/__tests__/scheduled-runs.test.ts",
    "src/scheduling/__tests__/model-config.test.ts",
    "src/scheduler/__tests__/schedule-apps-editor.db.test.ts",
  ],
  "src/agent/providers/opencode/adapter.ts": [
    "src/agent/providers/opencode/__tests__/adapter.test.ts",
    "src/agent/providers/opencode/__tests__/adapter-sandbox.test.ts",
    "src/agent/providers/opencode/__tests__/sandbox-cli-turn.test.ts",
  ],
  "src/agent/providers/opencode/event-mapper.ts": ["src/agent/providers/opencode/__tests__/event-mapper.test.ts"],
  "src/agent/providers/normalized-event.ts": [
    "src/agent/__tests__/loop-turn-failure-cause.test.ts",
    "src/db/migrations/185-agent-session-provider-health.test.ts",
  ],
  "src/agent/providers/provider.ts": ["src/agent/__tests__/loop.test.ts"],
  "src/agent/studio-voice-prompt.ts": ["src/agent/__tests__/studio-voice-prompt.test.ts"],
  "src/agent/orphan-session-recovery.ts": [
    "src/agent/__tests__/orphan-session-recovery.test.ts",
    "src/queue/__tests__/terminal-session-settlement.test.ts",
  ],
  "src/agent/task-status-sync.ts": [
    "src/agent/__tests__/task-status-sync.test.ts",
    "src/agent/__tests__/session-finalize.db.test.ts",
    "src/api/routes/__tests__/agent-task-move.db.test.ts",
  ],
  "src/agent/session-finalize.ts": [
    "src/agent/__tests__/session-finalize.test.ts",
    "src/agent/__tests__/session-finalize.db.test.ts",
  ],
  "src/agent/session-retry.ts": ["src/agent/__tests__/session-retry.test.ts"],
  "src/agent/session.ts": [
    "src/agent/__tests__/session.test.ts",
    "src/agent/__tests__/session-finalize.test.ts",
    "src/agent/__tests__/session-finalize.db.test.ts",
  ],
  "src/agent/transcript-media.ts": ["src/agent/__tests__/transcript-media.test.ts"],
  "src/db/migrations/056-projects-files.down.sql": ["src/db/migrations/056-projects-files.test.ts"],
  "src/db/migrations/056-projects-files.sql": ["src/db/migrations/056-projects-files.test.ts"],
  "src/db/migrations/059-default-project-generation-backfill.down.sql": [
    "src/db/migrations/059-default-project-generation-backfill.test.ts",
  ],
  "src/db/migrations/059-default-project-generation-backfill.sql": [
    "src/db/migrations/059-default-project-generation-backfill.test.ts",
  ],
  "src/db/migrations/214-push-subscriptions.sql": ["src/api/routes/__tests__/push-subscriptions.db.test.ts"],
  "src/db/migrations/214-push-subscriptions.down.sql": ["src/api/routes/__tests__/push-subscriptions.db.test.ts"],
  "src/db/migrations/215-push-subscriptions-hide-preview.sql": [
    "src/api/routes/__tests__/push-subscriptions.db.test.ts",
  ],
  "src/db/migrations/215-push-subscriptions-hide-preview.down.sql": [
    "src/api/routes/__tests__/push-subscriptions.db.test.ts",
  ],
  "src/db/migrations/216-push-deliveries.sql": ["src/push/__tests__/web-push-delivery-store.db.test.ts"],
  "src/db/migrations/216-push-deliveries.down.sql": ["src/push/__tests__/web-push-delivery-store.db.test.ts"],
  "src/db/migrations/217-agent-session-push-terminal-transition.sql": [
    "src/agent/__tests__/session-finalize.db.test.ts",
  ],
  "src/db/migrations/217-agent-session-push-terminal-transition.down.sql": [
    "src/agent/__tests__/session-finalize.db.test.ts",
  ],
  "src/db/migrations/218-task-notification-followers.down.sql": [
    "src/db/migrations/218-task-notification-followers.test.ts",
  ],
  "src/db/migrations/218-task-notification-followers.sql": [
    "src/db/migrations/218-task-notification-followers.test.ts",
  ],
  "src/db/migrations/243-agent-turn-settlement-receipt.sql": ["src/queue/__tests__/turn-settlement-store.db.test.ts"],
  "src/main.ts": [
    "src/api/__tests__/server-v2-cutover.test.ts",
    "src/queue/__tests__/agent-worker-no-prompt-skill-inference.test.ts",
    "src/shared/__tests__/startup-warnings.test.ts",
  ],
  "src/agent/workspace-pull-truncation-notice.ts": [
    "src/agent/__tests__/workspace-pull-truncation-notice.test.ts",
    "src/sandbox/__tests__/stale-base-overwrite.test.ts",
  ],
  "src/monitoring/pricing-table.ts": [
    "src/monitoring/__tests__/pricing-table.test.ts",
    "src/monitoring/__tests__/cost-aggregator.test.ts",
  ],
  "src/monitoring/cost-aggregator.ts": ["src/monitoring/__tests__/cost-aggregator.test.ts"],
  "src/monitoring/sentry.ts": [
    "src/connect/trust-root.test.ts",
    "src/monitoring/__tests__/sentry-credential-scrub.test.ts",
    "src/monitoring/__tests__/sentry-turn-secret-scrub.test.ts",
  ],
  "src/shared/logger.ts": ["src/shared/__tests__/logger.test.ts", ],
  "src/projects/project-runtime-target.ts": [
    "src/projects/__tests__/project-runtime-target.test.ts",
    "src/projects/__tests__/project-runtime-target.db.test.ts",
  ],
  "src/db/migrations/493-project-runtime-target.sql": ["src/projects/__tests__/project-runtime-target.db.test.ts"],
  "src/db/migrations/493-project-runtime-target.down.sql": ["src/projects/__tests__/project-runtime-target.db.test.ts"],
  "src/integrations/provider-subscription-legacy-compatibility.ts": [
    "src/integrations/provider-subscription-store.test.ts",
    "src/agent/provider-auth/__tests__/selection.test.ts",
    "src/db/migrations/244-remove-provider-cleanup-failure-state.test.ts",
  ],
  "src/sandbox/capabilities-seed.ts": ["src/sandbox/__tests__/capabilities-seed.test.ts"],
  "src/skills/manual-skill-manifest.ts": [
    "src/skills/__tests__/manual-skill-manifest.test.ts",
    "src/agent/__tests__/runtime-manual-skill-materialization.test.ts",
    "src/agent/__tests__/workspace-seed.test.ts",
    "src/agent/capabilities/__tests__/skill-tool.test.ts",
    "src/api/routes/__tests__/skills.test.ts",
  ],
  "src/skills/manual-skills.ts": ["src/skills/__tests__/manual-skills.test.ts"],
  "src/skills/skill-access.ts": ["src/skills/__tests__/skill-access.test.ts"],
  "src/skills/skill-cover.ts": ["src/skills/__tests__/skill-cover.test.ts"],
  "src/tools/mcp-skills.ts": ["src/agent/capabilities/__tests__/skill-tool.test.ts"],
  "src/queue/agent-worker.ts": [
    "src/queue/__tests__/agent-worker-no-prompt-skill-inference.test.ts",
    "src/queue/__tests__/agent-worker-final-delivery.test.ts",
    "src/queue/__tests__/agent-worker-usage-accounting.test.ts",
    "src/queue/__tests__/agent-worker-budget-quota.test.ts",
    "src/queue/__tests__/agent-worker-skills-mcp.test.ts",
    "src/queue/__tests__/agent-worker-terminal-crash-owner.db.test.ts",
    "src/queue/__tests__/transfer-chat-follow-up-settlement.db.test.ts",
    "src/queue/__tests__/agent-worker-provider-auth-terminal.test.ts",
    "src/queue/__tests__/agent-worker-project-vm-restart.test.ts",
    "src/queue/__tests__/agent-worker-brief-circuit.test.ts",
  ],
  "src/queue/provider-auth-containment.ts": ["src/queue/__tests__/provider-auth-containment.test.ts"],
  "src/queue/workspace-restore-diagnosis.ts": ["src/queue/__tests__/workspace-restore-diagnosis.test.ts"],
  "src/queue/sandbox-turn-policy.ts": ["src/queue/__tests__/sandbox-turn-policy.test.ts"],
  "src/queue/runtime-turn-lock.ts": [
    "src/queue/__tests__/runtime-turn-lock.test.ts",
    "src/sandbox/__tests__/concurrent-save-bridge.db.test.ts",
  ],
  "src/queue/runtime-turn-lock-pool.ts": ["src/queue/__tests__/runtime-turn-lock-pool.test.ts"],
  "src/queue/project-vm-lifecycle-lock.ts": ["src/queue/__tests__/project-vm-lifecycle-lock.db.test.ts"],
  "src/sandbox/chat-sandbox-name.ts": ["src/sandbox/__tests__/chat-sandbox-name.test.ts"],
  "src/sandbox/proxy/rate-limit.ts": ["src/sandbox/__tests__/proxy-rate-limit.test.ts"],
  "src/sandbox/proxy/templates-rag.ts": ["src/sandbox/proxy/__tests__/templates-rag-proxy.test.ts"],
  "src/sandbox/project-vm-drive-ops.ts": [
    "src/agent/agent-call/__tests__/workspace-isolation.test.ts",
    "src/agent/__tests__/workspace-ignore-rules.test.ts",
  ],
  "src/sandbox/project-vm-reaper.ts": ["src/api/routes/__tests__/projects.test.ts"],
  "src/db/migrations/303-project-drive-state.sql": ["src/db/migrations/303-project-drive-state.test.ts"],
  "src/db/migrations/303-project-drive-state.down.sql": ["src/db/migrations/303-project-drive-state.test.ts"],
  "src/queue/agent-turn-contract.ts": [
    "src/queue/__tests__/agent-worker-no-prompt-skill-inference.test.ts",
    "src/queue/__tests__/agent-worker-final-delivery.test.ts",
  ],
  "src/queue/turn-disposition.ts": ["src/queue/__tests__/turn-disposition.test.ts"],
  "src/queue/agent-turn-disposition-handler.ts": [
    "src/queue/__tests__/agent-turn-disposition-handler.test.ts",
    "src/queue/__tests__/agent-worker-final-delivery.test.ts",
    "src/queue/__tests__/turn-disposition.test.ts",
  ],
  "src/queue/media-runtime-config.ts": ["src/tools/__tests__/mcp-imagegen.test.ts"],
  "src/queue/runtime-skill-delivery.ts": ["src/queue/__tests__/runtime-skill-delivery.test.ts"],
  "src/queue/sandbox-recovery-admission.ts": ["src/queue/__tests__/sandbox-recovery-admission.test.ts"],
  "src/queue/stale-sandbox-retirement-authorization.ts": [
    "src/queue/__tests__/stale-sandbox-retirement-authorization.db.test.ts",
  ],
  "src/queue/saved-skill-catalog-readiness.ts": ["src/queue/__tests__/saved-skill-catalog-readiness.test.ts"],
  "src/queue/agent-turn-execution.ts": [
    "src/queue/__tests__/agent-turn-execution.test.ts",
    "src/queue/__tests__/turn-event-persist-before-publish.db.test.ts",
    "src/queue/__tests__/agent-turn-continuation.test.ts",
    "src/queue/__tests__/settlement-read-side-detection.db.test.ts",
  ],
  "src/queue/provider-drop-continuation.ts": [
    "src/queue/__tests__/provider-drop-continuation.test.ts",
    "src/queue/__tests__/agent-turn-continuation.test.ts",
  ],
  "src/queue/provider-retry-admission.ts": [
    "src/queue/__tests__/provider-retry-admission.test.ts",
    "src/queue/__tests__/settlement-mark-ordering.test.ts",
    "src/queue/__tests__/agent-worker-final-delivery.test.ts",
    "src/queue/__tests__/agent-worker-usage-accounting.test.ts",
  ],
  "src/queue/agent-runtime-tool-config.ts": [
    "src/agent/capabilities/__tests__/suggest-custom-app.test.ts",
    "src/queue/__tests__/schedule-tool-wiring.test.ts",
    "src/queue/__tests__/skill-tool-wiring.test.ts",
  ],
  "src/queue/terminal-session-settlement.ts": [
    "src/queue/__tests__/terminal-session-settlement.test.ts",
    "src/queue/__tests__/transfer-chat-follow-up-settlement.db.test.ts",
    "src/queue/__tests__/settlement-recovery.db.test.ts",
    "src/queue/__tests__/legacy-follow-up-drain.db.test.ts",
    "src/agent/__tests__/session-finalize.db.test.ts",
  ],
  // `getQueuedJob` answers from queue membership; the chat-order wait reads it over real Redis.
  "src/queue/queue-manager.ts": [
    "src/queue/__tests__/queue-manager.test.ts",
    "src/queue/__tests__/queue-manager-payload-loss.integration.test.ts",
    "src/queue/__tests__/queue-live-job-payloads.integration.test.ts",
    "src/queue/__tests__/earlier-turn-order.db.test.ts",
  ],
  // Which queued delivery may run now: dequeue skip rules, and waiting behind the chat's earlier turn.
  "src/queue/queued-delivery-guard.ts": [
    "src/queue/__tests__/queued-delivery-guard.test.ts",
    "src/queue/__tests__/earlier-turn-order.db.test.ts",
    "src/queue/__tests__/agent-worker-earlier-turn-order.test.ts",
  ],
  "src/queue/agent-crash-terminal-transition.ts": [
    "src/queue/__tests__/agent-crash-terminal-transition.test.ts",
    "src/queue/__tests__/terminal-session-settlement.test.ts",
    "src/agent/__tests__/orphan-session-recovery.test.ts",
  ],
  "src/queue/agent-turn-push-outcome.ts": ["src/queue/__tests__/agent-turn-push-outcome.test.ts"],
  "src/queue/child-proxy-auth.ts": ["src/queue/__tests__/child-proxy-auth.test.ts"],
  "src/queue/cursor-fusion-worker.ts": ["src/queue/__tests__/stopped-agent-call-child-usage.test.ts"],
  "src/queue/private-fs-operation-lifecycle.ts": ["src/queue/__tests__/private-fs-operation-lifecycle.test.ts"],
  "src/queue/sandbox-turn-provider-admission.ts": [
    "src/queue/__tests__/sandbox-turn-provider-admission.test.ts",
    "src/queue/__tests__/sandbox-turn-provider-admission.db.test.ts",
    "src/queue/__tests__/legacy-follow-up-drain.test.ts",
  ],
  "src/queue/settlement-recovery.ts": [
    "src/queue/__tests__/settlement-recovery.db.test.ts",
    "src/queue/__tests__/terminal-session-settlement.test.ts",
  ],
  "src/queue/post-provider-settlement.ts": ["src/queue/__tests__/post-provider-settlement.test.ts"],
  "src/queue/settlement-redelivery.ts": [
    "src/queue/__tests__/agent-worker-final-delivery.test.ts",
    "src/queue/__tests__/settlement-recovery.db.test.ts",
  ],
  "src/queue/turn-provider-completion.ts": ["src/queue/__tests__/turn-provider-completion.db.test.ts"],
  "src/queue/turn-settlement-store.ts": [
    "src/queue/__tests__/terminal-session-settlement.test.ts",
    "src/queue/__tests__/turn-settlement-store.test.ts",
    "src/queue/__tests__/turn-settlement-store.db.test.ts",
    "src/queue/__tests__/turn-settlement-migration-parity.test.ts",
  ],
  "src/security/egress-policy.ts": ["src/security/__tests__/egress-policy.test.ts"],
  "src/push/web-push-config.ts": ["src/push/__tests__/web-push-config.test.ts"],
  "src/push/web-push-crypto.ts": ["src/push/__tests__/web-push-crypto.test.ts"],
  "src/push/web-push-delivery-store.ts": ["src/push/__tests__/web-push-delivery-store.db.test.ts"],
  "src/push/web-push-sender.ts": [
    "src/push/__tests__/web-push-delivery-store.db.test.ts",
    "src/push/__tests__/web-push-sender.test.ts",
  ],
  "src/push/task-settlement-notifier.ts": ["src/push/__tests__/web-push-delivery-store.db.test.ts"],
  "src/push/task-settlement-payload.ts": ["src/push/__tests__/task-settlement-payload.test.ts"],
  "src/notifications/task-followers.ts": ["src/notifications/__tests__/task-followers.test.ts"],
  "src/sandbox/bridge-limits.ts": [
    "src/agent/__tests__/workspace-pull-truncation-notice.test.ts",
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/workspace-pull-archive-script.test.ts",
  ],
  "src/sandbox/bridge-diagnosis.ts": ["src/sandbox/__tests__/bridge-diagnosis.test.ts"],
  "src/sandbox/workspace-pull-metadata-script.ts": ["src/sandbox/__tests__/workspace-pull-archive-script.test.ts"],
  "src/sandbox/snapshot-storage-cost.ts": ["src/sandbox/__tests__/snapshot-storage-cost.test.ts"],
  "src/sandbox/workspace-push-provenance.ts": ["src/sandbox/__tests__/file-bridge.test.ts"],
  "src/queue/workspace-push-telemetry.ts": ["src/queue/__tests__/workspace-push-telemetry.test.ts"],
  "src/sandbox/file-bridge.ts": [
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/bridge-roundtrip.test.ts",
    "src/sandbox/__tests__/stale-base-overwrite.test.ts",
    "src/sandbox/__tests__/concurrent-save-bridge.db.test.ts",
  ],
  "src/sandbox/workspace-stale-base-guard.ts": [
    "src/sandbox/__tests__/stale-base-overwrite.test.ts",
    "src/sandbox/__tests__/file-bridge.test.ts",
  ],
  "src/sandbox/workspace-pull-archive-script.ts": [
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/bridge-roundtrip.test.ts",
    "src/sandbox/__tests__/workspace-pull-archive-script.test.ts",
    "src/sandbox/__tests__/workspace-bridge-project-ignore.test.ts",
  ],
  "src/sandbox/workspace-bridge-path-policy.ts": [
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/bridge-roundtrip.test.ts",
    "src/sandbox/__tests__/workspace-pull-archive-script.test.ts",
    "src/sandbox/__tests__/workspace-bridge-project-ignore.test.ts",
  ],
  "src/sandbox/workspace-pull-pagination.ts": [
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/bridge-roundtrip.test.ts",
    "src/sandbox/__tests__/workspace-pull-archive-script.test.ts",
  ],
  "src/sandbox/workspace-pull-baseline.ts": [
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/bridge-roundtrip.test.ts",
  ],
  "src/sandbox/workspace-pull-convergence.ts": [
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/bridge-roundtrip.test.ts",
  ],
  "src/sandbox/workspace-pull-delta.ts": [
    "src/sandbox/__tests__/file-bridge.test.ts",
    "src/sandbox/__tests__/bridge-roundtrip.test.ts",
    "src/sandbox/__tests__/workspace-pull-diagnostics.test.ts",
  ],
  "src/runtime/runtime-proxy-tokens.ts": ["src/runtime/__tests__/runtime-proxy-tokens.test.ts"],
  "src/runtime/runtime-wire.ts": [
    "src/runtime/__tests__/runtime-wire.test.ts",
    "src/db/migrations/320-runtime-studio-tools-audience.test.ts",
    "src/db/migrations/492-runtime-tokens-browse-audience.test.ts",
  ],
  "src/db/migrations/492-runtime-tokens-browse-audience.sql": [
    "src/db/migrations/492-runtime-tokens-browse-audience.test.ts",
  ],
  "src/db/migrations/492-runtime-tokens-browse-audience.down.sql": [
    "src/db/migrations/492-runtime-tokens-browse-audience.test.ts",
  ],
  "src/sandbox/proxy/tokens.ts": [
    "src/sandbox/__tests__/proxy-tokens.test.ts",
    "src/sandbox/__tests__/site-management-proxy.test.ts",
  ],
  "src/sandbox/proxy/ingress-headers.ts": ["src/sandbox/proxy/__tests__/anthropic-proxy-hardening.test.ts"],
  "src/sandbox/proxy/site-management.ts": ["src/sandbox/__tests__/site-management-proxy.test.ts"],
  "src/sandbox/proxy/broker-request-log.ts": ["src/sandbox/proxy/__tests__/broker-request-log.test.ts"],
  "src/agent/dev-server.ts": ["src/agent/__tests__/dev-server.test.ts"],
  "src/agent/runner-mcp-bundle-gate.ts": ["src/agent/__tests__/runner-mcp-bundle-gate.test.ts"],
  "src/api/lib/app-runtime-session-vm.ts": ["src/api/lib/__tests__/app-runtime-session-vm.test.ts"],
  "src/api/routes/vercel-app-task-lock.ts": ["src/api/routes/__tests__/vercel-app-task-lock.test.ts"],
  "src/sandbox/backends/noop.ts": ["src/sandbox/__tests__/noop-backend.test.ts"],
  "src/sandbox/bridge-transfer.ts": ["src/sandbox/__tests__/bridge-transfer.test.ts"],
  "src/sandbox/proxy/handler.ts": [
    "src/sandbox/proxy/__tests__/openrouter-image-admission.test.ts",
    "src/sandbox/proxy/__tests__/brokered-media-billing.test.ts",
    "src/sandbox/proxy/__tests__/media-request-replay.test.ts",
    "src/tools/imagegen/__tests__/image-dropped-response-replay.test.ts",
  ],
  // One keyed media request is paid upstream at most once: the broker store and
  // the dependency-free wire contract the sandbox MCP bundles import.
  "src/sandbox/proxy/media-request-replay.ts": [
    "src/sandbox/proxy/__tests__/media-request-replay.test.ts",
    "src/tools/imagegen/__tests__/image-dropped-response-replay.test.ts",
  ],
  "src/sandbox/proxy/media-request-replay-contract.ts": [
    "src/sandbox/proxy/__tests__/media-request-replay-contract.test.ts",
    "src/sandbox/proxy/__tests__/media-request-replay.test.ts",
    "src/tools/imagegen/__tests__/openrouter-client-request-key.test.ts",
    "src/tools/imagegen/__tests__/openrouter-video-client.test.ts",
    "src/tools/imagegen/__tests__/image-dropped-response-replay.test.ts",
  ],
  "src/sandbox/proxy/brokered-media-usage.ts": [
    "src/sandbox/proxy/__tests__/brokered-media-usage.test.ts",
    "src/sandbox/proxy/__tests__/brokered-media-billing.test.ts",
  ],
  "src/monitoring/brokered-media-ledger.ts": [
    "src/monitoring/__tests__/brokered-media-ledger.test.ts",
    "src/queue/__tests__/brokered-media-settlement.test.ts",
  ],
  "src/monitoring/mcp-usage-extractor.ts": [
    "src/monitoring/__tests__/mcp-usage-extractor.test.ts",
    "src/agent/__tests__/task-conversation-settlement.db.test.ts",
  ],
  "src/queue/brokered-media-settlement.ts": ["src/queue/__tests__/brokered-media-settlement.test.ts"],
  "src/queue/legacy-follow-up-drain.ts": [
    "src/queue/__tests__/legacy-follow-up-drain.test.ts",
    "src/queue/__tests__/legacy-follow-up-drain.db.test.ts",
    "src/queue/__tests__/terminal-session-settlement.test.ts",
  ],
  "src/sandbox/proxy/openrouter-image-admission.ts": ["src/sandbox/proxy/__tests__/openrouter-image-admission.test.ts"],
  "src/tools/imagegen/studio-media-refusal.ts": ["src/tools/imagegen/__tests__/openrouter-video-client.test.ts"],
  "src/tools/imagegen/model-catalog.ts": ["src/tools/imagegen/__tests__/model-catalog.test.ts"],
  "src/tools/imagegen/openrouter-client.ts": [
    "src/tools/imagegen/__tests__/openrouter-client.test.ts",
    "src/tools/imagegen/__tests__/openrouter-images-api.test.ts",
    "src/tools/imagegen/__tests__/image-aspect-ratio.test.ts",
    "src/tools/imagegen/__tests__/openrouter-client-request-key.test.ts",
    "src/tools/imagegen/__tests__/image-dropped-response-replay.test.ts",
  ],
  "src/tools/imagegen/image-aspect-ratio.ts": [
    "src/tools/imagegen/__tests__/image-aspect-ratio.test.ts",
    "src/tools/imagegen/__tests__/openrouter-images-api.test.ts",
  ],
  "src/tools/imagegen/openrouter-images-api.ts": [
    "src/tools/imagegen/__tests__/openrouter-images-api.test.ts",
    "src/tools/imagegen/__tests__/image-aspect-ratio.test.ts",
  ],
  "src/tools/imagegen/openrouter-error-envelope.ts": [
    "src/tools/imagegen/__tests__/openrouter-error-envelope.test.ts",
    "src/tools/imagegen/__tests__/openrouter-images-api.test.ts",
    "src/tools/imagegen/__tests__/openrouter-video-client.test.ts",
    "src/sandbox/proxy/__tests__/media-request-replay.test.ts",
  ],
  "src/integrations/provider-subscription-crypto.ts": [
    "src/integrations/__tests__/provider-subscription-crypto.test.ts",
  ],
  "src/shared/base64.ts": [
    "src/shared/__tests__/base64.test.ts",
    "src/tools/imagegen/__tests__/openrouter-images-api.test.ts",
    "src/integrations/__tests__/provider-subscription-crypto.test.ts",
  ],
  "src/tools/imagegen/inline-image-fit.ts": [
    "src/tools/imagegen/__tests__/inline-image-fit.test.ts",
    "src/tools/__tests__/mcp-imagegen.test.ts",
    "src/queue/__tests__/video-generation-worker.test.ts",
  ],
  "src/tools/imagegen/__tests__/stub-ffmpeg.ts": [
    "src/tools/__tests__/mcp-imagegen.test.ts",
    "src/queue/__tests__/video-generation-worker.test.ts",
  ],
  "src/tools/imagegen/local-image-resolver.ts": [
    "src/tools/imagegen/__tests__/inline-image-fit.test.ts",
    "src/tools/__tests__/mcp-imagegen.test.ts",
  ],
  "src/tools/mcp-imagegen.ts": [
    "src/tools/__tests__/mcp-imagegen.test.ts",
    "src/tools/__tests__/cursor-imagegen-stdio.test.ts",
    "src/tools/__tests__/imagegen-chat-image-model.test.ts",
  ],
  "src/agent/artifact-discovery.ts": ["src/agent/__tests__/artifact-discovery.test.ts"],
  "src/agent/providers/provider-output.ts": [
    "src/agent/providers/__tests__/provider-output-resent-launch.test.ts",
    "src/agent/providers/__tests__/provider-output-adapters.test.ts",
  ],
  "src/agent/providers/opencode/sandbox-env.ts": ["src/agent/providers/opencode/__tests__/sandbox-env.test.ts"],
  "src/agent/compaction/auto-compact-trigger.ts": [
    "src/agent/compaction/__tests__/auto-compact-trigger.test.ts",
    "src/agent/compaction/__tests__/auto-compact-trigger.db.test.ts",
    "src/agent/compaction/__tests__/context-window-catalog-parity.test.ts",
  ],
  "src/agent/workspace-prompt.ts": [
    "src/agent/__tests__/loop-prompt.test.ts",
    "src/agent/__tests__/workspace-prompt.test.ts",
    "src/agent/__tests__/workspace-prompt-keychain.test.ts",
    "src/agent/capabilities/__tests__/skill-paths-resolve-from-cwd.test.ts",
  ],
  "src/db/migrations/208-sandbox-turn-admissions.sql": [
    "src/queue/__tests__/sandbox-turn-provider-admission.test.ts",
    "src/queue/__tests__/sandbox-turn-provider-admission.db.test.ts",
  ],
  "src/db/migrations/208-sandbox-turn-admissions.down.sql": [
    "src/queue/__tests__/sandbox-turn-provider-admission.test.ts",
    "src/queue/__tests__/sandbox-turn-provider-admission.db.test.ts",
  ],
  "src/gallery-publish/migrate.ts": ["src/gallery-publish/__tests__/migrate.db.test.ts"],
  "src/sites-publish-bundle/constants.ts": ["src/sites-publish-bundle/__tests__/manifest.test.ts"],
  "src/agent/task-conversation-display.ts": ["src/agent/__tests__/task-conversation-display.test.ts"],
  "src/agent/task-conversation-user-presentation.ts": ["src/agent/__tests__/task-conversation-display.test.ts"],
  "src/agent/task-conversation-context.ts": ["src/agent/__tests__/task-conversation-context.test.ts"],
  "src/agent/project-chat-context.ts": ["src/agent/__tests__/project-chat-context.test.ts"],
  "src/agent/capabilities/project-chats-tool.ts": ["src/agent/capabilities/__tests__/project-chats-tool.test.ts"],
  "src/projects/project-chats.ts": ["src/projects/__tests__/project-chats-delivery-reconciler.test.ts"],
  "src/projects/project-chats-delivery-reconciler.ts": [
    "src/projects/__tests__/project-chats-delivery-reconciler.test.ts",
  ],
  // The owed-post predicate the reconciler re-queues by and chat activity reads.
  "src/projects/project-chat-delivery-input.ts": [
    "src/projects/__tests__/project-chat-delivery-input.test.ts",
    "src/queue/__tests__/runaway-guard-owed-post-loop.db.test.ts",
  ],
  "src/agent/installed-agent-tools-prompt.ts": ["src/agent/__tests__/installed-agent-tools-prompt.test.ts"],
  "src/agent/mcp-bindings.ts": ["src/agent/__tests__/mcp-bindings.test.ts"],
  "src/agent/mcp-runtime-merge.ts": [
    "src/agent/__tests__/mcp-runtime-merge.test.ts",
    "src/agent/__tests__/installed-agent-tools-prompt.test.ts",
    "src/monitoring/__tests__/mcp-connector-call-extractor.test.ts",
  ],
  "src/monitoring/mcp-connector-call-extractor.ts": [
    "src/monitoring/__tests__/mcp-connector-call-extractor.test.ts",
    "src/queue/__tests__/agent-worker-skills-mcp.test.ts",
  ],
  "src/queue/turn-mcp-telemetry.ts": [
    "src/queue/__tests__/turn-mcp-telemetry.test.ts",
    "src/queue/__tests__/agent-worker-skills-mcp.test.ts",
  ],
  "src/tools/imagegen/openrouter-generation-cost.ts": [
    "src/tools/imagegen/__tests__/openrouter-generation-cost.test.ts",
  ],
  "src/tools/imagegen/openrouter-video-client.ts": [
    "src/tools/imagegen/__tests__/openrouter-video-client.test.ts",
    "src/tools/imagegen/__tests__/openrouter-video-server-matrix.test.ts",
  ],
  "src/tools/imagegen/log-helpers.ts": ["src/tools/imagegen/__tests__/log-helpers.test.ts"],
  "src/queue/video-error-messages.ts": [
    "src/queue/__tests__/video-error-messages.test.ts",
    "src/tools/imagegen/__tests__/openrouter-video-client.test.ts",
    "src/monitoring/__tests__/mcp-usage-extractor.test.ts",
    "src/tools/__tests__/mcp-imagegen.test.ts",
  ],
  "src/sandbox/proxy/upstream-transport-contract.ts": [
    "src/tools/imagegen/__tests__/openrouter-video-client.test.ts",
    "src/tools/imagegen/__tests__/openrouter-video-server-matrix.test.ts",
  ],
  // The route projection is shared by both transcript wires, so a change to it
  // has to satisfy the SSE envelope and the REST serializer together — that
  // pairing is the whole reason it lives in one place.
  "src/agent/message-execution-context.ts": [
    "src/agent/__tests__/message-execution-context.test.ts",
    "src/agent/__tests__/task-conversation-display.test.ts",
  ],
  "src/agent/public-agent-envelope.ts": ["src/agent/__tests__/task-conversation-display.test.ts"],
  // `browse_url`'s failure reporting and its SSRF/egress boundary. `browse-core`
  // owns the split-sink classification; `browser-utils` owns the typed guard
  // rejection and the shared goto/egress helpers both the tool and the sandbox
  // proxy call, so its focused set spans all three.
  "src/tools/browser/browse-core.ts": [
    "src/tools/browser/__tests__/browse-core.test.ts",
    "src/sandbox/__tests__/browse-proxy.test.ts",
  ],
  // The broker lane owns the per-call pinned browser and its bounded close; the
  // browse suite proves the shared core it drives.
  "src/sandbox/proxy/browse.ts": [
    "src/sandbox/__tests__/browse-proxy.test.ts",
    "src/tools/browser/__tests__/browse-core.test.ts",
  ],
  "src/tools/browser-utils.ts": [
    "src/tools/__tests__/browser-utils.test.ts",
    "src/tools/browser/__tests__/browse-core.test.ts",
    "src/security/__tests__/egress-policy.test.ts",
  ],
  "src/api/lib/workspace-chat-attachment-projection.ts": [
    "src/api/lib/__tests__/workspace-chat-attachment-projection.test.ts",
  ],
  "src/api/routes/agent-message-skills.ts": ["src/api/routes/__tests__/agent-message-skills.test.ts"],
  "src/api/routes/agent-message.ts": ["src/connect/services/runs.test.ts"],
  "src/api/lib/agent-turn-submit-inputs.ts": [
    "src/api/routes/__tests__/turn-entry-route-admission.test.ts",
    "src/queue/__tests__/queued-follow-up-route-decision-wiring.test.ts",
  ],
  "src/tasks/create-task-for-actor.ts": [
    "src/tasks/__tests__/create-task-for-actor.test.ts",
    "src/api/routes/__tests__/tasks-create.test.ts",
  ],
  "src/api/routes/agent-question.ts": [
    "src/api/routes/__tests__/agent-question.test.ts",
    "src/api/routes/__tests__/agent-question.db.test.ts",
  ],
  // Retry provenance decides what the next attempt records as the user's ask,
  // so it re-runs its own suite and the handler suite that persists the result.
  "src/api/lib/agent-message-retry.ts": ["src/api/lib/__tests__/agent-message-retry.test.ts"],
  // Route admission decides what actually runs, so it re-runs the handler suite
  // and the contract suites it enforces.
  "src/api/routes/agent-message-route-admission.ts": [
    "src/api/routes/__tests__/agent-message-route-admission.test.ts",
    "src/agent/model-capabilities/__tests__/admission.test.ts",
    "src/agent/model-capabilities/__tests__/resolve-route.test.ts",
    "src/queue/__tests__/provider-auth-order-gate.db.test.ts",
  ],
  // The MCP tool failure codes and the admin classifier are one contract split
  // across two directories, so every producer selects the parity guard too.
  "src/tools/mcp-tool-error.ts": ["src/tools/__tests__/mcp-tool-error.test.ts"],
  "src/tools/workspace-path.ts": [
    "src/tools/__tests__/workspace-path.test.ts",
    "src/tools/__tests__/mcp-tool-error.test.ts",
  ],
  "src/tools/quality-scorer.ts": [
    "src/tools/__tests__/quality-scorer.test.ts",
    "src/tools/__tests__/mcp-tool-error.test.ts",
  ],
  "src/tools/mcp-quality.ts": [
    "src/tools/__tests__/mcp-quality.test.ts",
    "src/tools/__tests__/landing-runtime-server.test.ts",
  ],
  "src/tools/mcp-browser.ts": [
    "src/tools/__tests__/mcp-browser.test.ts",
    "src/tools/__tests__/mcp-browser-turn-budget.test.ts",
    "src/tools/__tests__/mcp-browser-partial-capture.test.ts",
    "src/tools/browser/__tests__/lazy-load-scroll.test.ts",
    "src/tools/browser/__tests__/screenshot-page-partial.test.ts",
    "src/tools/browser/__tests__/page-realm-deadline.test.ts",
    "src/tools/__tests__/shared-headless-chromium.test.ts",
  ],
  "src/tools/mcp-site-management.ts": [
    "src/tools/__tests__/mcp-site-management.test.ts",
    "src/tools/__tests__/required-tool-arguments-described.test.ts",
  ],
  "src/tools/mcp-site-management-client.ts": [
    "src/tools/__tests__/mcp-site-management-client.test.ts",
    "src/tools/__tests__/required-tool-arguments-described.test.ts",
  ],
  "src/tools/mcp-studio-plan.ts": ["src/tools/__tests__/required-tool-arguments-described.test.ts"],
  "src/agent/capabilities/browser-tabs-tool.ts": ["src/agent/capabilities/__tests__/browser-tabs-tool.test.ts"],
  "src/tools/mcp-project-files.ts": ["src/tools/__tests__/mcp-project-files-description-parity.test.ts"],
  "src/tools/mcp-studio-docs.ts": ["src/tools/__tests__/mcp-studio-docs.test.ts"],
  "src/tools/mcp-templates.ts": ["src/shared/__tests__/types.test.ts"],
  "src/agent/capabilities/tool-argument-guide.ts": ["src/tools/__tests__/required-tool-arguments-described.test.ts"],
  "src/agent/capabilities/studio-plan-tool.ts": [
    "src/agent/__tests__/budget-pause-snapshot.test.ts",
    "src/agent/__tests__/task-conversation-display.test.ts",
    "src/agent/provider-auth/__tests__/failure-classifier.test.ts",
    "src/tools/__tests__/required-tool-arguments-described.test.ts",
  ],
  "src/tools/__tests__/list-mcp-tools.ts": ["src/tools/__tests__/required-tool-arguments-described.test.ts"],
  "src/project-files/agent-project-file-sync.ts": [
    "src/project-files/__tests__/agent-project-file-sync.test.ts",
    "src/project-files/__tests__/agent-project-file-organize.test.ts",
    "src/agent/capabilities/__tests__/site-management-tool.test.ts",
    "src/sandbox/__tests__/site-management-proxy.test.ts",
  ],
  "src/tools/__tests__/fixtures/mcp-site-management-host-fixture.ts": [
    "src/tools/__tests__/mcp-site-management.test.ts",
  ],
  "src/agent/capabilities/site-management-tool.ts": ["src/agent/capabilities/__tests__/site-management-tool.test.ts"],
  "src/agent/capabilities/site-publish-folder-incomplete.ts": [
    "src/agent/capabilities/__tests__/site-publish-folder-incomplete.test.ts",
    "src/agent/capabilities/__tests__/site-management-tool.test.ts",
  ],
  "src/agent/site-management-workspace-projector.ts": ["src/agent/capabilities/__tests__/site-management-tool.test.ts"],
  "src/sandbox/site-management-workspace-projector.ts": ["src/sandbox/__tests__/site-management-proxy.test.ts"],
  "src/tools/project-files-workspace-attestor.ts": ["src/tools/__tests__/project-files-workspace-attestor.test.ts"],
  "src/api/routes/projects.ts": [
    "src/api/routes/__tests__/projects.test.ts",
    "src/api/routes/__tests__/project-site-lifecycle.db.test.ts",
  ],
  "src/api/lib/site-project-subdomain.ts": [
    "src/api/lib/__tests__/site-project-subdomain.test.ts",
    "src/api/lib/__tests__/site-project-subdomain-rename.db.test.ts",
    "src/api/routes/__tests__/project-site-lifecycle.db.test.ts",
  ],
  // Both host-routed entry points gate on this module's reserved-host set
  // before they touch the database, so a change here is a routing change in
  // each of them, not only in the helper's own unit test.
  "src/api/lib/site-domain-helpers.ts": [
    "src/api/lib/__tests__/site-domain-helpers.test.ts",
    "src/api/routes/__tests__/site-app-proxy.test.ts",
    "src/api/routes/__tests__/sites-helpers-public-serving.test.ts",
  ],
  "src/api/lib/site-app-domain.ts": [
    "src/api/lib/__tests__/site-app-domain.test.ts",
    "src/api/routes/__tests__/project-site-lifecycle.db.test.ts",
  ],
  "src/api/routes/sites-helpers.ts": [
    "src/api/routes/__tests__/sites-helpers-public-serving.db.test.ts",
    "src/api/routes/__tests__/sites-helpers-public-serving.test.ts",
    "src/api/routes/__tests__/sites-helpers-site-management.test.ts",
    "src/api/routes/__tests__/sites-helpers-source-path.test.ts",
    "src/api/routes/__tests__/project-site-lifecycle.db.test.ts",
    "src/api/lib/__tests__/site-config.db.test.ts",
  ],
  "src/api/routes/site-platform-access.ts": [
    "src/api/routes/__tests__/site-platform-access.test.ts",
    "src/api/routes/__tests__/site-platform-access.mount.test.ts",
    "src/api/routes/__tests__/sites-helpers-public-serving.db.test.ts",
    "src/api/routes/__tests__/site-app-proxy.test.ts",
  ],
  "src/api/routes/site-app-proxy.ts": [
    "src/api/routes/__tests__/site-app-proxy.test.ts",
    "src/api/routes/__tests__/project-site-lifecycle.db.test.ts",
  ],
  "src/api/routes/sites.ts": ["src/api/routes/__tests__/sites-helpers-public-serving.db.test.ts"],
  "src/api/lib/site-config.ts": [
    "src/api/lib/__tests__/site-config.test.ts",
    "src/api/lib/__tests__/site-config.db.test.ts",
  ],
  "src/db/migrations/373-site-publish-config.sql": ["src/api/lib/__tests__/site-config.db.test.ts"],
  "src/db/migrations/373-site-publish-config.down.sql": ["src/api/lib/__tests__/site-config.db.test.ts"],
  "src/db/migrations/379-chat-pins.sql": ["src/db/migrations/379-chat-pins.test.ts"],
  "src/db/migrations/379-chat-pins.down.sql": ["src/db/migrations/379-chat-pins.test.ts"],
  "src/db/migrations/369-sites-platform-access.sql": ["src/db/migrations/369-sites-platform-access.test.ts"],
  "src/db/migrations/369-sites-platform-access.down.sql": ["src/db/migrations/369-sites-platform-access.test.ts"],
  "src/api/lib/site-publish-root.ts": [
    "src/api/lib/__tests__/site-publish-root.test.ts",
    "src/api/lib/__tests__/site-auto-publish.test.ts",
    "src/api/lib/__tests__/site-config.db.test.ts",
  ],
  "src/api/lib/site-auto-publish.ts": [
    "src/api/lib/__tests__/site-auto-publish.test.ts",
    "src/api/lib/__tests__/site-publish-pages.test.ts",
    "src/agent/capabilities/__tests__/site-management-tool.test.ts",
  ],
  "src/api/lib/site-publish-source-files.ts": [
    "src/api/lib/__tests__/site-publish-source-files.test.ts",
    "src/agent/capabilities/__tests__/site-management-tool.test.ts",
  ],
  "src/workspace-rollout/workspace-project-rollout-state.ts": [
    "src/workspace-rollout/__tests__/workspace-project-rollout-state.test.ts",
    "src/api/routes/__tests__/projects.test.ts",
    "src/api/routes/__tests__/project-site-lifecycle.db.test.ts",
  ],
  "src/workspace-rollout/workspace-project-rollout-snapshot.ts": [
    "src/workspace-rollout/__tests__/workspace-project-rollout-snapshot.test.ts",
  ],
  "src/queue/agent-turn-failure-cause.ts": [
    "src/queue/__tests__/agent-turn-failure-cause-route-refusal.test.ts",
    "src/queue/__tests__/agent-worker-project-vm-restart.test.ts",
  ],
  "src/queue/agent-worker-lifecycle.ts": ["src/queue/__tests__/agent-worker-lifecycle.test.ts"],
  "src/queue/settled-turn-lease.ts": ["src/queue/__tests__/settled-turn-lease.test.ts"],
  "src/queue/turn-failure.ts": ["src/queue/__tests__/turn-failure.test.ts"],
  "src/queue/sandbox-stream-recovery.ts": [
    "src/queue/__tests__/sandbox-stream-recovery.test.ts",
    "src/queue/__tests__/agent-turn-execution.test.ts",
  ],
  "src/queue/session-cost-guard.ts": [
    "src/queue/__tests__/session-cost-guard.test.ts",
    "src/queue/__tests__/session-cost-guard.db.test.ts",
  ],
  "src/agent/provider-auth/failure-classifier.ts": ["src/agent/provider-auth/__tests__/failure-classifier.test.ts"],
  "src/api/routes/task-preview-backfill.ts": [
    "src/api/routes/__tests__/task-preview-backfill.test.ts",
    "src/api/routes/__tests__/task-preview-failure-reason.test.ts",
  ],
  "src/api/routes/task-preview-failure-reason.ts": [
    "src/api/routes/__tests__/task-preview-failure-reason.test.ts",
    "src/api/routes/__tests__/task-preview-backfill.test.ts",
  ],
  "src/shared/html-asset-refs.ts": [
    "src/gallery-publish/__tests__/external-media.test.ts",
    "src/gallery-publish/__tests__/preflight.test.ts",
    "src/shared/__tests__/html-asset-refs.test.ts",
    "src/api/lib/__tests__/site-auto-publish.test.ts",
    "src/tools/deploy/__tests__/deploy-assets.test.ts",
  ],
  "src/shared/redact-url-secrets.ts": [
    "src/connect/trust-root.test.ts",
    "src/monitoring/__tests__/sentry-credential-scrub.test.ts",
  ],
  "src/shared/artifact-paths.ts": ["src/tools/__tests__/landing-runtime-server.test.ts"],
  "src/tools/mcp-app-runtime.ts": [
    "src/tools/__tests__/mcp-app-runtime-unavailable-declaration.test.ts",
    "src/tools/__tests__/mcp-app-runtime-broker.test.ts",
  ],
  // The standalone bundle DigitalOcean runtimes and Vercel Sandboxes load; the
  // bundle test holds it under the bootstrap's per-bundle byte bound (#4541).
  "src/tools/mcp-app-runtime-client.ts": [
    "src/tools/__tests__/mcp-app-runtime-unavailable-declaration.test.ts",
    "src/tools/__tests__/mcp-app-runtime-broker.test.ts",
    "src/tools/__tests__/mcp-app-runtime-bundle.test.ts",
  ],
  "src/agent/capabilities/app-runtime-tool-names.ts": [
    "src/tools/__tests__/mcp-app-runtime-unavailable-declaration.test.ts",
    "src/tools/__tests__/mcp-app-runtime-bundle.test.ts",
  ],
  "src/runtime/mcp-bundle-set.ts": [
    "src/runtime/__tests__/mcp-bundle-set.test.ts",
    "src/tools/__tests__/mcp-app-runtime-bundle.test.ts",
  ],
  "src/tools/browser/lazy-load-scroll.ts": [
    "src/tools/browser/__tests__/lazy-load-scroll.test.ts",
    "src/tools/browser/__tests__/page-realm-deadline.test.ts",
    "src/tools/__tests__/mcp-browser-partial-capture.test.ts",
  ],
  "src/tools/browser/screenshot-page-partial.ts": [
    "src/tools/browser/__tests__/screenshot-page-partial.test.ts",
    "src/tools/__tests__/mcp-browser-partial-capture.test.ts",
  ],
  "src/tools/browser/page-realm-deadline.ts": [
    "src/tools/browser/__tests__/page-realm-deadline.test.ts",
    "src/tools/browser/__tests__/lazy-load-scroll.test.ts",
  ],
  "src/tools/playwright-launch.ts": [
    "src/tools/__tests__/shared-headless-chromium.test.ts",
    "src/tools/__tests__/playwright-launch.test.ts",
  ],
  "src/tools/page-screenshot.ts": [
    "src/tools/__tests__/mcp-browser.test.ts",
    "src/tools/__tests__/shared-headless-chromium.test.ts",
    "src/tools/browser/__tests__/page-realm-deadline.test.ts",
  ],
  "src/tools/task-preview-capture.ts": ["src/tools/__tests__/shared-headless-chromium.test.ts"],
  "src/tools/landing-quality-receipt.ts": ["src/tools/__tests__/landing-runtime-server.test.ts"],
  "src/shared/startup-warnings.ts": ["src/shared/__tests__/startup-warnings.test.ts"],
  "src/shared/types/events.ts": [
    "src/connect/services/runs.test.ts",
    "src/queue/__tests__/agent-turn-author.test.ts",
    "src/shared/types/__tests__/agent-turn-failure-cause-parity.test.ts",
    "src/agent/__tests__/loop-turn-failure-cause.test.ts",
    // `AgentMessageRouteProvenance` is declared here and pinned on both wires:
    // the SSE envelope above and the REST transcript here. Editing the
    // interface without running both would let one wire drift silently.
    "src/agent/__tests__/task-conversation-display.test.ts",
    "src/agent/__tests__/runtime-provenance.test.ts",
  ],
  "src/agent/capabilities/apps-tool.ts": [
    "src/tools/__tests__/required-tool-arguments-described.test.ts",
    ...APPS_TURN_DB_TESTS,
  ],
  "src/api/apps-composition.ts": APPS_ROUTE_DB_TESTS,
  "src/api/server-route-apps-entries.ts": APPS_ROUTE_DB_TESTS,
  "src/api/routes/__tests__/apps-connect-harness.ts": APPS_ROUTE_DB_TESTS,
  "src/api/routes/admin-apps-health.ts": ["src/api/apps-composition.db.test.ts"],
  "src/api/routes/apps-catalog.ts": [
    "src/api/apps-composition.db.test.ts",
    "src/api/routes/__tests__/apps-catalog.db.test.ts",
  ],
  "src/api/routes/apps-composio-webhook.ts": ["src/api/routes/__tests__/apps-composio-webhook.db.test.ts"],
  "src/api/routes/apps-connections.ts": [
    ...APPS_ROUTE_DB_TESTS,
    "src/api/routes/__tests__/apps-connections.test.ts",
    "src/api/routes/__tests__/custom-mcp-oauth-routes.test.ts",
  ],
  "src/api/routes/apps-interest.ts": [
    "src/api/apps-composition.db.test.ts",
    "src/api/routes/__tests__/apps-catalog.db.test.ts",
  ],
  "src/apps/__tests__/apps-fixtures.ts": [...APPS_TURN_DB_TESTS],
  "src/apps/app-auth-config.ts": [
    "src/api/routes/__tests__/apps-composio-webhook.db.test.ts",
    "src/api/routes/__tests__/apps-connections.db.test.ts",
    "src/apps/app-auth-config.db.test.ts",
  ],
  "src/apps/app-catalog-overlay.ts": ["src/apps/app-catalog-overlay.test.ts", "src/apps/app-catalog-sync.test.ts"],
  "src/apps/app-catalog-store.ts": [
    "src/api/routes/__tests__/apps-catalog.db.test.ts",
    "src/api/routes/__tests__/apps-connections.db.test.ts",
    "src/apps/app-catalog-sync.test.ts",
  ],
  "src/apps/app-catalog-sync.ts": [
    "src/api/routes/__tests__/apps-catalog.db.test.ts",
    "src/apps/app-catalog-sync.test.ts",
  ],
  "src/apps/app-chat-access.ts": ["src/apps/__tests__/apps-turn-access.db.test.ts"],
  "src/apps/app-connect-page.ts": ["src/apps/app-connect-page.test.ts"],
  "src/apps/app-connect-state.ts": [
    "src/api/routes/__tests__/apps-connections.db.test.ts",
    "src/apps/app-connect-state.test.ts",
  ],
  "src/apps/app-connection-revoke.ts": [
    "src/account-deletion/app-connections.db.test.ts",
    "src/api/routes/__tests__/apps-connections.db.test.ts",
  ],
  "src/apps/app-connections-store.ts": [
    "src/api/routes/__tests__/apps-composio-webhook.db.test.ts",
    "src/api/routes/__tests__/apps-connections.db.test.ts",
  ],
  "src/apps/app-interest-store.ts": ["src/api/routes/__tests__/apps-catalog.db.test.ts"],
  "src/apps/app-sessions.ts": APPS_TURN_DB_TESTS,
  "src/apps/app-usage-reconciler.ts": ["src/api/apps-composition.db.test.ts", "src/apps/app-usage-reconciler.test.ts"],
  "src/apps/app-wire.ts": [
    "src/apps/app-catalog-overlay.test.ts",
    "src/db/migrations/347-apps-connections.test.ts",
    "src/db/migrations/349-apps-catalog-long-tail.test.ts",
  ],
  "src/apps/apps-runtime.ts": ["src/api/apps-composition.db.test.ts", ...APPS_TURN_DB_TESTS],
  "src/apps/apps-service.ts": [...APPS_TURN_DB_TESTS],
  "src/apps/composio-client.ts": [
    "src/api/routes/__tests__/apps-catalog.db.test.ts",
    "src/apps/app-catalog-sync.test.ts",
    "src/apps/composio-client.test.ts",
    "src/apps/composio-tool-router.test.ts",
    "src/apps/composio-usage-logs.test.ts",
  ],
  "src/apps/composio-tool-router.ts": ["src/apps/composio-tool-router.test.ts"],
  "src/apps/composio-usage-logs.ts": ["src/apps/composio-usage-logs.test.ts"],
  "src/apps/testing/fake-composio.ts": FAKE_COMPOSIO_TESTS,
  "src/apps/testing/fake-composio-toolkits.ts": FAKE_COMPOSIO_TESTS,
  "src/apps/tool-kind.ts": ["src/apps/tool-kind.test.ts"],
  "src/apps/turn-author.ts": [
    "src/apps/__tests__/apps-turn-access.db.test.ts",
    "src/scheduler/__tests__/schedule-apps-editor.db.test.ts",
  ],
  "src/apps/agent-bound-content.ts": [
    "src/apps/__tests__/apps-agent-content.db.test.ts",
    "src/apps/agent-bound-content.test.ts",
  ],
  "src/api/routes/apps-logos.ts": [
    "src/api/apps-composition.db.test.ts",
    "src/api/routes/__tests__/apps-logos.test.ts",
  ],
  "src/scheduling/scheduled-fire-apps.ts": ["src/scheduler/__tests__/schedule-apps-editor.db.test.ts"],
  ...appsMigration("350-apps-connections-toolkit-cascade"),
  ...appsMigration("351-scheduled-runs-instructions-editor"),
  ...appsMigration("352-apps-usage-payers", []),
  ...appsMigration("346-usage-connector-usage"),
  ...appsMigration("347-apps-connections", ["src/db/migrations/349-apps-catalog-long-tail.test.ts"]),
  ...appsMigration("348-apps-chat-sessions"),
  ...appsMigration("349-apps-catalog-long-tail"),
  "src/monitoring/connector-usage-store.ts": ["src/monitoring/__tests__/usage-store-connector-usage.db.test.ts"],
  "src/db/migrations/357-gallery-media-optimize-jobs.sql": [
    "src/db/migrations/357-gallery-media-optimize-jobs.test.ts",
    "src/gallery-media/optimize-worker.db.test.ts",
    "src/api/routes/gallery-upload.test.ts",
  ],
  "src/db/migrations/357-gallery-media-optimize-jobs.down.sql": [
    "src/db/migrations/357-gallery-media-optimize-jobs.test.ts",
  ],
  "src/db/migrations/360-explore-catalog.sql": [
    "src/db/migrations/360-explore-catalog.test.ts",
    "src/gallery-media/optimize-worker.db.test.ts",
  ],
  "src/db/migrations/360-explore-catalog.down.sql": ["src/db/migrations/360-explore-catalog.test.ts"],
  "src/gallery-media/optimize-worker.ts": [
    "src/gallery-media/optimize-worker.test.ts",
    "src/gallery-media/optimize-worker.db.test.ts",
  ],
  "src/gallery-media/skill-cover-optimizer.ts": [
    "src/gallery-media/skill-cover-optimizer.test.ts",
    "src/gallery-media/optimize-worker.test.ts",
  ],
  "src/monitoring/metrics-collector.ts": ["src/monitoring/__tests__/metrics-collector.test.ts"],
  "src/monitoring/usage-store.ts": [
    "src/monitoring/__tests__/cost-aggregator.test.ts",
    "src/monitoring/__tests__/usage-store-connector-usage.db.test.ts",
    "src/monitoring/__tests__/usage-store.test.ts",
    "src/monitoring/__tests__/usage-token-sources.db.test.ts",
  ],
  "src/monitoring/usage-type-buckets.ts": [
    "src/monitoring/__tests__/usage-store.test.ts",
    "src/monitoring/__tests__/user-usage-detail.test.ts",
  ],
  "src/monitoring/user-usage-detail.ts": [
    "src/monitoring/__tests__/broker-model-breakdown.test.ts",
    "src/monitoring/__tests__/user-usage-detail.test.ts",
  ],
  "src/api/lib/gallery-file-kind.ts": ["src/api/lib/gallery-file-kind.test.ts"],
  "src/api/lib/gallery-preview-token.ts": [
    "src/api/lib/gallery-preview-token.test.ts",
    "src/api/__tests__/artifact-static-server.test.ts",
    "src/api/__tests__/server-artifact-access.test.ts",
  ],
  "src/api/lib/gallery-public-item-query.ts": [
    "src/api/lib/gallery-public-item-query.test.ts",
    "src/api/lib/gallery-public-item-query.db.test.ts",
    "src/api/routes/gallery.test.ts",
  ],
  "src/api/routes/agent-cwd-miss-reason.ts": ["src/api/routes/__tests__/agent-cwd.test.ts"],
  "src/api/routes/agent-cwd.ts": ["src/api/routes/__tests__/agent-cwd.test.ts"],
  "src/api/routes/artifact-static.ts": [
    "src/api/routes/__tests__/artifact-static.test.ts",
    "src/api/__tests__/artifact-static-server.test.ts",
  ],
  "src/api/routes/explore-featured.ts": [
    "src/api/routes/explore-featured.test.ts",
    "src/api/routes/explore-featured.db.test.ts",
  ],
  "src/api/routes/gallery-files.ts": ["src/api/routes/__tests__/gallery-files.db.test.ts"],
  "src/api/routes/gallery-likes.ts": [
    "src/api/routes/__tests__/gallery-likes.db.test.ts",
    "src/api/routes/gallery-social.test.ts",
  ],
  "src/api/routes/gallery-preview-link.ts": ["src/api/routes/__tests__/gallery-preview-link.db.test.ts"],
  "src/api/routes/gallery-sections.ts": [
    "src/api/routes/gallery-sections.db.test.ts",
    "src/api/routes/gallery-social.test.ts",
  ],
  "src/api/routes/gallery-submissions.ts": [
    "src/api/routes/gallery-submissions.test.ts",
    "src/api/routes/__tests__/gallery-submissions.db.test.ts",
  ],
  "src/api/routes/gallery-submit.ts": ["src/api/routes/__tests__/gallery-submit.db.test.ts"],
  "src/api/routes/gallery-thumbnail.ts": ["src/api/routes/gallery.test.ts"],
  "src/api/routes/user-profiles.ts": ["src/api/routes/__tests__/user-profiles.test.ts"],
  "src/api/server-artifact-access.ts": [
    "src/api/__tests__/server-artifact-access.test.ts",
    "src/api/__tests__/artifact-static-server.test.ts",
    "src/api/routes/__tests__/gallery-preview-link.db.test.ts",
  ],
  "src/api/server-route-gallery-entries.ts": ["src/api/__tests__/trends-routes-mounted.test.ts"],
  "src/gallery-publish/config.ts": ["src/gallery-publish/__tests__/config.test.ts"],
  "src/gallery-publish/session-source.ts": ["src/gallery-publish/__tests__/session-source.test.ts"],
};

/**
 * A skill file exists in four places: the canonical source, plus one generated copy
 * per provider. `bootstrap.ts` writes the three copies from the canonical directory,
 * so editing a prompt and regenerating changes all four paths in one commit.
 *
 * That is why a per-path entry in the map above cannot express this. The first
 * unmapped copy in the changed set throws and the whole run selects nothing — so
 * mapping only the canonical path leaves the guard as dead as if nothing were mapped.
 * Match the skill directory instead, wherever the copy happens to live.
 */
const SKILL_ROOTS = ["src/agent/capabilities/skills", ".claude/skills", ".codex/skills", ".opencode/skills"] as const;

/**
 * Keyed by skill directory name, so every copy of a skill selects its guards. Only
 * skills that actually have a parity guard appear; anything else still falls through
 * to the map above and its "no mapping" error, which is the correct prompt to add one.
 */
const SKILL_PARITY_TESTS: Readonly<Record<string, readonly string[]>> = {
  "agent-fusion": ["src/agent/capabilities/__tests__/agent-fusion-skill-parity.test.ts"],
  "artifact-planning": ["src/agent/capabilities/__tests__/artifact-planning-skill-parity.test.ts"],
  "memory-transfer": ["src/agent/capabilities/__tests__/memory-transfer-skill-contract.test.ts"],
  "remotion-video": ["src/agent/capabilities/__tests__/remotion-video.test.ts"],
  "schedule-management": ["src/agent/capabilities/__tests__/schedule-management-skill-parity.test.ts"],
  "site-management": ["src/agent/capabilities/__tests__/site-management-skill-parity.test.ts"],
};

export function skillParityTestsForPath(path: string): readonly string[] | null {
  for (const root of SKILL_ROOTS) {
    if (!path.startsWith(`${root}/`)) continue;
    const skill = path.slice(root.length + 1).split("/")[0];
    return SKILL_PARITY_TESTS[skill] ?? null;
  }
  return null;
}

function selectItsFilesOwnerTest(path: string): readonly string[] | undefined {
  const match = path.match(/^scripts\/its-files\/([^/]+)\.ts$/);
  return match ? [`${ITS_FILES_TEST_ROOT}/${match[1]}.test.ts`] : undefined;
}

function selectFixtureOwnerTest(path: string): readonly string[] | undefined {
  return path.startsWith("src/agent/__tests__/fixtures/generation-floor/")
    ? ["src/agent/__tests__/generation-floor-fixtures.test.ts"]
    : undefined;
}

export function selectChangedWorkerTests(changedPaths: readonly string[]): string[] {
  const selected = new Set<string>();
  for (const changedPath of changedPaths) {
    if (!changedPath.startsWith(WORKER_PREFIX)) continue;
    const path = changedPath.slice(WORKER_PREFIX.length);
    if (path.endsWith(".test.ts")) {
      selected.add(path);
      continue;
    }
    const parityTests = skillParityTestsForPath(path);
    if (parityTests) {
      for (const testPath of parityTests) selected.add(testPath);
      continue;
    }
    if (LINT_OWNED_SURFACES.has(path)) {
      selected.add(LINT_RATCHET_TEST);
      continue;
    }
    const mapped = FOCUSED_TESTS_BY_SURFACE[path] ?? selectItsFilesOwnerTest(path) ?? selectFixtureOwnerTest(path);
    if (!mapped) throw new Error(`No focused test mapping for changed worker surface: ${path}`);
    for (const testPath of mapped) selected.add(testPath);
  }
  if (selected.size === 0) throw new Error("No worker test surfaces changed");
  return [...selected].sort();
}
