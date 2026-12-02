/**
 * Which worker test files each governed CI suite runs — declared once, read by
 * the workflow.
 *
 * Test selection used to live inside workflow YAML as hand-typed path lists.
 * Nothing connected those lists to the tests on disk, so fourteen settlement
 * and workspace-bridge suites were written, reviewed, and merged without ever
 * entering CI (issue #1864). They were the strongest evidence on the board and
 * the only thing that had ever run them was a human, once, by hand.
 *
 * Two properties fix that, and both are enforced by
 * `scripts/__tests__/ci-test-suites.test.ts`:
 *
 *   1. A suite may name a *family* by glob, not only exact files. A new
 *      `*settlement*.test.ts` joins CI the moment it lands, with no edit here.
 *   2. `GOVERNED_TEST_FAMILIES` is checked against the whole worker tree. A
 *      test file in a governed family that no suite resolves is a hard failure,
 *      so a family member written outside the globbed directories still cannot
 *      slip through unlisted.
 *
 * A pattern that matches nothing is also a failure: a renamed or deleted file
 * must not leave CI quietly running one suite fewer than the manifest claims.
 */

import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import ts from "typescript";

/**
 * Where a suite's tests are executed, which decides what the workflow guard
 * demands of the job that runs it.
 *
 * `linux-pool` — a step inside the required `Tests` job on the self-hosted
 * runner pool. That job can initialise its own PostgreSQL cluster, so
 * database-backed suites execute there instead of skipping.
 *
 * There is deliberately no container or hosted-runner variant yet: the native
 * Landlock suite needs the musl Bun production ships inside a Linux container,
 * the pool installs no Docker daemon by security design
 * (deploy/ci-runners/README.md), and GitHub-hosted runners cannot start on
 * this account. When either boundary moves, that suite joins this manifest as
 * a new runner kind rather than a bare workflow, so the same guards apply.
 */
export type CiTestSuiteRunner = "linux-pool";

export interface CiTestSuite {
  /** Stable id passed to this file's CLI by the workflow step that runs it. */
  readonly id: string;
  /** Workflow file, relative to `.github/workflows/`, that runs this suite. */
  readonly workflow: string;
  /** Job key inside that workflow. */
  readonly job: string;
  /**
   * `dorny/paths-filter` key that decides whether that suite's steps run.
   *
   * Resolving a suite correctly is worth nothing if the step never starts.
   * The filter is the second half of the same contract, so it is named here
   * and checked against `patterns` by this manifest's guard.
   */
  readonly triggerFilter: string;
  readonly runner: CiTestSuiteRunner;
  /** Exact paths or globs, relative to `worker-engine/`. Each must match. */
  readonly patterns: readonly string[];
  /**
   * Exact paths the patterns match but another suite runs instead. A family glob cannot
   * express "all but this file", so a file that must run on its own trigger (the three
   * heavy files that run on a pull request only when their own paths change) is carved
   * out here and claimed by the suite that owns it; the guard fails a path that no other
   * suite claims.
   */
  readonly except?: readonly string[];
}

/** Prefix that turns a suite-relative pattern into a repository-relative one. */
export const WORKER_PATH_PREFIX = "worker-engine/";

export interface GovernedTestFamily {
  readonly name: string;
  /** Matched against the test file's basename, not its directory. */
  readonly filename: RegExp;
}

/**
 * Families whose every member must be resolved by some suite above.
 *
 * These are the surfaces whose verdicts a silent CI hole already cost us once:
 * turn settlement (#1801) and the workspace file bridge (#1818). Adding a
 * family here is how a new area buys the same protection. The filesystem
 * confinement policy family (#1800) is the named next candidate — blocked
 * until a runner exists that can execute its native Landlock suite (see
 * CiTestSuiteRunner above).
 */
export const GOVERNED_TEST_FAMILIES: readonly GovernedTestFamily[] = [
  { name: "turn settlement", filename: /settlement/ },
  { name: "workspace file bridge", filename: /bridge/ },
];

export const CI_TEST_SUITES: readonly CiTestSuite[] = [
  {
    // Runtime persistence and provisioning use real PostgreSQL. The runner route
    // test also builds the MCP bundle set DigitalOcean bootstrap downloads, so a
    // bundle that outgrows its bound fails here instead of booting runtimes
    // without their tools (issue #4541); the `api` area is outside Worker suites.
    id: "runtime-db",
    workflow: "tests.yml",
    job: "tests-db-a",
    triggerFilter: "runtime_db",
    runner: "linux-pool",
    patterns: ["src/db/migrations/492-runtime-tokens-browse-audience.test.ts"],
  },
  {
    // Queue admission, redelivery and retirement contracts need real rows and Redis.
    id: "queue-admission-db",
    workflow: "tests.yml",
    job: "tests-db-a",
    triggerFilter: "queue_admission_db",
    runner: "linux-pool",
    patterns: [
      "src/queue/__tests__/crawl-worker.test.ts",
      "src/queue/__tests__/legacy-follow-up-drain.db.test.ts",
      // The orphan-session watchdog's liveness read is Lua; only a real Redis proves it.
      "src/queue/__tests__/queue-live-job-payloads.integration.test.ts",
      "src/queue/__tests__/sandbox-turn-provider-admission.db.test.ts",
      "src/queue/__tests__/sandbox-turn-provider-admission.test.ts",
      "src/queue/__tests__/stale-sandbox-retirement-authorization.db.test.ts",
    ],
  },
  {
    // Template retrieval and ingestion share pgvector-backed repository data.
    id: "rag-templates-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "rag_templates_db",
    runner: "linux-pool",
    patterns: [
      "src/jobs/__tests__/ingest-repo-templates.test.ts",
      "src/jobs/__tests__/reembed-templates.test.ts",
      "src/rag/__tests__/calls-store.test.ts",
      "src/rag/__tests__/retrieve.test.ts",
      "src/tools/__tests__/mcp-templates-rag.test.ts",
      "src/tools/__tests__/mcp-video-studio-db.test.ts",
    ],
  },
  {
    id: "joined-team-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "governed_db",
    runner: "linux-pool",
    patterns: [
      "src/auth/__tests__/joined-team*.db.test.ts",
      // The per-project runtime target defaults to Vercel when absent, accepts
      // only the closed target set, and cascades when the project is deleted.
      "src/projects/__tests__/project-runtime-target.db.test.ts",
      // The provider-auth writer's runtime-kind tuple must stay equal to the
      // migration 494 CHECK it feeds, including real cloud runner acceptance.
      "src/agent/provider-auth/__tests__/runtime-store-materialization-kinds.db.test.ts",
      // Landed on main (3fe758bd6c) alongside this guard and claimed by
      // nothing, so the guard counts it unclaimed for every branch. Same
      // auth domain and same real-PostgreSQL need as the rest of this lane.
      "src/auth/resend-verification-email.db.test.ts",
      // Connect Awesomic (open-source edition): the awesomic_connection store, the daily
      // heartbeat and the Connect/callback/skip/Disconnect routes, over real PostgreSQL.
      // Exact paths: this always-triggered lane needs no workflow edit for the new directory.
      "src/awesomic-cloud/__tests__/connection-store.oss.test.ts",
      "src/awesomic-cloud/__tests__/heartbeat.oss.test.ts",
      "src/api/routes/__tests__/awesomic-connection.oss.test.ts",
      // Sign-up, sign-in, verification and password-reset integration against real
      // PostgreSQL and Redis (the job starts both). It proves the reset link stays out of
      // the response without the explicit local opt-in. Previously unclaimed debt.
      "src/__tests__/auth.test.ts",
      // The dev sign-in route and its route-table gate. No database, but it lives under
      // `src/api`, which Worker suites skip, so this always-triggered lane runs it.
      "src/api/routes/__tests__/dev-login-as.test.ts",
      // The sign-up route: verification email, delivery refusal, and the invite a sign-up
      // carries into its verify link. No database, but it lives under `src/api`, which
      // Worker suites skip, so no other lane runs it.
      "src/api/routes/__tests__/auth-register.test.ts",
      "src/__tests__/invites.test.ts",
      "src/__tests__/teams.test.ts",
      "src/api/routes/__tests__/push-subscriptions.db.test.ts",
      // PATCH /auth/me: the snake_case wire keys the settings page sends, and the
      // model-availability toggles. No database, but under `src/api`, which
      // Worker suites skip, so no other lane ran them.
      "src/api/routes/__tests__/auth-update-me.test.ts",
      "src/api/routes/__tests__/auth-agent-model-toggles.test.ts",
      // First run and self-host hardening (open-source row B1): install with the one-time
      // code, the sign-up guard, site hosts kept off the API, a cross-team chat's team, and
      // the test-template fast path. Real PostgreSQL and Redis over the same auth tables.
      "src/api/__tests__/auth-install.oss.test.ts",
      "src/api/__tests__/core-hardening.oss.test.ts",
      "src/api/__tests__/site-host-isolation.oss.test.ts",
      "src/api/__tests__/task-team-id.oss.test.ts",
      "src/db/__tests__/migrations-fast-path.oss.test.ts",
      // No database, but under `src/agent`, which Worker suites skip: a Studio boots with no
      // provider key and a keyless turn is refused before any provider.
      "src/agent/model-capabilities/__tests__/keyless-studio.oss.test.ts",
      // QR sign-in: the protocol's helpers, and the full request/offer/approve/complete
      // flows through the real session issuer against real PostgreSQL. Both live under
      // `src/api`, which Worker suites skip.
      "src/api/routes/__tests__/qr-login.test.ts",
      "src/api/routes/__tests__/qr-login.db.test.ts",
      // The sign-in route table: verify-access, QR sign-in and devices keep their paths and access.
      "src/api/__tests__/server-route-sign-in-entries.test.ts",
      // Settings › Account › Devices: list and revoke the caller's own sessions, and the
      // device label the session issuer stores (migration 376), against real PostgreSQL.
      "src/api/routes/__tests__/account-sessions.db.test.ts",
      "src/db/migrations/378-native-push-tokens-session.test.ts",
      "src/db/migrations/404-user-marketing-visitors-sync.test.ts",
      // The daily-activity upsert under concurrent writers, and retention leaving the
      // sign-in and activity ledgers alone, need real PostgreSQL.
      "src/api/middleware/__tests__/user-activity.db.test.ts",
      "src/db/migrations/312-user-codex-route.test.ts",
      "src/db/migrations/313-credit-topup-personal-budget.test.ts",
      "src/db/migrations/355-membership-spend-limit.test.ts",
      "src/db/migrations/356-team-budgets.test.ts",
      "src/db/migrations/371-team-agent-subscriptions-has-active-talent-plan.test.ts",
      // The team logo column is read by login and Team settings on the same teams table.
      "src/db/migrations/376-team-logo.test.ts",
      // What a plan request asks for: existing rows stay agent asks, the CHECK admits only
      // agent and talent, and the down migration drops the column, on real PostgreSQL.
      "src/db/migrations/416-team-plan-requests-kind.test.ts",
      // The old $20 tier's display name: only `basic` becomes Legacy, and the down restores it.
      "src/db/migrations/463-legacy-agent-plan-name.test.ts",
      // Chats for every team: unflagged teams turn on, explicit values stay, and the
      // teams column default starts new teams with chats, on real PostgreSQL.
      "src/db/migrations/419-chat-v1-all-teams.test.ts",
      // Sign-in and daily-activity ledgers: method/impersonator CHECKs, one row per user and
      // day, and team/user cascades need real PostgreSQL.
      "src/db/migrations/380-user-sign-ins-daily-activity.test.ts",
      // Explore catalog schema, personal-app scopes/activity, and the complete
      // deterministic local fixture set all need the same real PostgreSQL lane.
      "src/db/migrations/360-explore-catalog.test.ts",
      // The per-chat apps switch becomes an opt-out column; the down migration
      // must drop opt-out rows before the column, which needs real PostgreSQL.
      "src/db/migrations/364-chat-app-access-opt-out.test.ts",
      // Per-person chat stars: one row per person and chat, removed with either,
      // which only real PostgreSQL constraints and cascades can show.
      "src/db/migrations/379-chat-pins.test.ts",
      // Skill covers: a media job has exactly one owner (trend or skill) and
      // cascades with its skill; CHECK and partial-unique behaviour need real PostgreSQL.
      // Who may see and set a member's spending limit: the team owner or a
      // platform admin, never a team admin, a plain member or the member
      // themselves; and the admin tab's grant can no longer become a budget.
      // No database, but the files sit under `src/api`, which the Worker
      // suites step excludes, so without this claim they ran nowhere.
      "src/api/routes/__tests__/team-settings.test.ts",
      "src/api/routes/__tests__/teams.test.ts",
      // The signed-in user payload's `can_send_talent_tasks`: who the server says may
      // send a talent task. No database; same `src/api` reason as above.
      "src/api/routes/__tests__/user-payload.test.ts",
      "src/sandbox/proxy/__tests__/sandbox-usage-reconciler.db.test.ts",
      "src/memory/__tests__/memory-service.db.test.ts",
      "src/memory/__tests__/memory-manual-add.db.test.ts",
      "src/api/routes/__tests__/memory-routes.mount.test.ts",
      "src/api/__tests__/server-memory-handlers.test.ts",
      "src/memory/__tests__/memory-refresh-service.db.test.ts",
      "src/projects/__tests__/project-transfer-submission.db.test.ts",
      "src/db/migrations/263-memory-refresh-cursor-authority.test.ts",
      // Migration 271 gates `teams.allowed_agent_models`: the NULL-means-no-
      // restriction default and the CHECK that refuses an empty array. Both are
      // database behaviour, so the file is DB-gated and would skip everywhere
      // else. It joins this lane rather than starting its own because it is the
      // same `teams`/membership domain and the same real-PostgreSQL need as the
      // rest of it. The empty-array CHECK is exactly the bug only a real
      // database caught: `array_length('{}', 1)` is NULL, not 0, so a `>= 1`
      // check passed the empty array it was written to forbid.
      "src/db/migrations/271-team-allowed-agent-models.test.ts",
      // Migration 272 is 271's sibling for the two media categories. It is
      // claimed here for the same reason, and it carries one assertion 271
      // could not: a team that had already restricted its TEXT models must
      // still read as unrestricted for images and video after this migration
      // runs. That is the deploy case, and only a real database proves it.
      "src/db/migrations/272-team-allowed-media-models.test.ts",
      // Migration 288 gives a submitted case its own motion-cover column, which
      // is what stops a clip from overwriting the project link, and the tags and
      // description the author writes. The column shapes, a row holding link,
      // still and clip at once, and the tag/description checks are database
      // behaviour, so the file is DB-gated and skips everywhere else.
      "src/db/migrations/288-gallery-submission-fields.test.ts",
      // The same migration moves gallery categories into a table. Listing the
      // active rows in tab order and the foreign key that refuses an unknown
      // category are database behaviour, so this file is DB-gated too.
      "src/api/lib/gallery-categories.db.test.ts",
      // The admin gallery list carries the card author under the same
      // profile_public gate as the public list; the projection is SQL, so the
      // proof needs real rows.
      "src/api/routes/__tests__/gallery-admin-list.db.test.ts",
      // Owner edits to a submission: which cover survives a link change and
      // which edits send the case back to review are UPDATE semantics, so the
      // proof needs real rows.
      "src/api/routes/__tests__/gallery-submissions.db.test.ts",
      // The file listing reads only the active publish's rows and hides
      // unpublished items from the public; both are SQL, so the proof needs
      // real rows.
      "src/api/routes/__tests__/gallery-files.db.test.ts",
      // Trends content protection: the owner/admin preview link is issued off
      // the publish rows, a submission copies a private page as its owner, and
      // the one-off unshare of Trends-made public pages flips only matched
      // share rows. All three are SQL over real rows.
      "src/api/routes/__tests__/gallery-preview-link.db.test.ts",
      "src/api/routes/__tests__/gallery-submit.db.test.ts",
      // Which run a gallery item may screenshot, freeze or clone is a join
      // across users, memberships, tasks and runs, so the proof needs real rows.
      "src/api/routes/__tests__/gallery-run-authority.db.test.ts",
      // Trends social (migration 321): one like/copy per person, the bounded
      // models column and their cascades are database behaviour. The public
      // item projection, likes, detect, sections and the media backfill all
      // read or write those rows in SQL, so their proof needs real rows too.
      "src/db/migrations/321-trends-social.test.ts",
      "src/api/lib/gallery-public-item-query.db.test.ts",
      "src/api/routes/__tests__/gallery-likes.db.test.ts",
      "src/api/routes/gallery-detect.db.test.ts",
      "src/api/routes/gallery-sections.db.test.ts",
      "src/gallery-media/backfill.test.ts",
      // The Trends media web-copy queue (migration 354): its one-off enqueue of
      // existing uploads, and the worker's claim, lease, retry and fenced settle,
      // are SKIP LOCKED / CHECK / cascade behaviour only real PostgreSQL proves.
      "src/db/migrations/357-gallery-media-optimize-jobs.test.ts",
      "src/gallery-media/optimize-worker.db.test.ts",
      "src/video-studio/__tests__/video-storage-cleanup-claim.db.test.ts",
      // Custom MCP lifecycle and binding cleanup require the same real PostgreSQL lane.
      "src/api/routes/__tests__/mcp-custom-servers.db.test.ts",
      "src/api/routes/__tests__/custom-mcp-oauth-race.db.test.ts",
      // A personal app bound to a shared chat mounts only on its creator's turns.
      "src/agent/__tests__/mcp-personal-app-binding.db.test.ts",
      "src/agent/__tests__/custom-mcp-user-token.db.test.ts",
      "src/db/migrations/305-mcp-user-scope-bindings.test.ts",
      // Keychain: the sealed-shape CHECK, one name per scope, and the team and
      // editor foreign keys are database behaviour, so this file is DB-gated.
      "src/db/migrations/319-keychain-entries.test.ts",
      // Which keys a turn reads (its project, its team, the sender's own keys in
      // that team) and the sealed-key count are SQL, so they need real rows.
      "src/keychain/__tests__/repository.db.test.ts",
      // The keychain routes' authorization and 400 codes. No database, but the
      // file sits under `src/api`, which the Worker suites step excludes.
      "src/api/routes/__tests__/keychain.test.ts",
      // The message route stamps a chat's first message with the session's
      // Stop count, which is what lets Pause cancel it before it starts. The
      // worker-side tests hand-build that payload, so this focused file is the
      // CI proof that both first-message enqueues still write the stamp. It
      // needs real rows.
      "src/api/routes/__tests__/agent-message-stop-count.db.test.ts",
      // A reload after Pause reads `stop_requested` while the stopped turn still saves
      // its files, and only until a later turn starts or is claimed. That rule reads the
      // recorded Stop seq against lifecycle rows, so it needs real rows.
      "src/api/routes/__tests__/agent-task-session-stop.db.test.ts",
      // Opening a chat reads its effort and model from the first and latest rows only, and
      // returns its versions and latest context usage with the session. Those reads are
      // indexed SQL over real session rows, so they need real PostgreSQL.
      "src/api/routes/__tests__/agent-task-session-lookups.db.test.ts",
      "src/api/routes/__tests__/agent-task-session-versions.db.test.ts",
      "src/db/migrations/397-work-item-preferred-talent.test.ts",
      // Migration 449: a bare agent assignee (no provider) is allowed; a user or talent id still
      // is not, and down.sql backfills the provider before restoring the old CHECK.
      "src/db/migrations/449-work-item-agent-any-provider.test.ts",
      // Migrations 323-327 remain after the shared-credit rollback so databases
      // that already applied them keep a valid, monotonic migration history.
      // Their up/down and constraint contracts therefore stay required in CI.
      // Migration 381 drops what 324-327 created except project_collaborators.source.
      "src/db/migrations/323-marketplace-talent-identities.test.ts",
      "src/db/migrations/324-marketplace-task-projects.test.ts",
      "src/db/migrations/325-marketplace-task-project-backfills.test.ts",
      "src/db/migrations/326-shared-credits-split.test.ts",
      "src/db/migrations/327-credit-sharing-decisions.test.ts",
      "src/db/migrations/381-marketplace-shared-credits-drop.test.ts",
      "src/db/migrations/382-marketplace-talent-access.test.ts",
      // 398 keeps chat-v1 conversations (dm, group_chat, thread) out of 382's talent trigger.
      "src/db/migrations/398-talent-trigger-agent-tasks-only.test.ts",
      // The effective collaborator rule as rewritten for speed, against its previous SQL over one matrix.
      "src/projects/__tests__/effective-collaborator-equivalence.db.test.ts",
      // Sidebar chat and search pages read per project: order, ties and cursors on real rows.
      "src/api/routes/__tests__/sidebar-navigation-pages.db.test.ts",
      "src/db/migrations/453-talent-pack-direct-clock.test.ts",
      "src/db/migrations/454-trial-confirmations.test.ts",
      // Who pays for a turn: the payer team recorded per turn, the recorded
      // session's payer backfill and the recorded usage that follows it. The payer
      // is row behaviour, so it needs real rows.
      "src/db/migrations/405-marketplace-talent-access-sender-pays.test.ts",
      // A designer pays with, and writes on the plan of, their own team in every chat of the client's project.
      "src/db/migrations/423-designer-pays-own-team.test.ts",
      // A platform admin pays with their own team in any chat, never the client's (#4593).
      "src/db/migrations/428-admin-pays-own-team.test.ts",
      // Dictation and a schedule's first fire pay like the person's turns in the project (#4594).
      "src/db/migrations/429-project-payer-team.test.ts",
      // A Talent brief is Studio-funded (#4622): admitted without an Agent plan, capped per
      // task by an atomic reservation, and its usage marked out of every Agent allowance.
      "src/db/migrations/432-talent-brief-studio-funded.test.ts",
      // Which level wrote a Talent brief (#4707): its agent or the brief form. Scratch-schema
      // pattern as 333; the CHECK vocabulary only bites against a real PostgreSQL.
      "src/db/migrations/435-talent-brief-source.test.ts",
      // Talent tasks start matching at the first prompt (#4990): the brief columns and their CHECKs,
      // the EE-only seeded-off switch, and both down migrations, against real PostgreSQL.
      "src/db/migrations/464-human-matching-first.test.ts",
      // The task-type inference records its spend under its own ledger source (#4990).
      "src/db/migrations/467-human-task-type-spend-source.test.ts",
      // The Marketplace-drafted level (#4708): 'marketplace' joins that vocabulary and the brief
      // keeps the draft it asked for. Same scratch-schema pattern as 435.
      "src/db/migrations/475-talent-brief-marketplace-draft.test.ts",
      // Talent task Planner mode (#5162): the nullable planner description and its down migration.
      "src/db/migrations/477-talent-planner-brief.test.ts",
      // Migration 331's welcome backfill and the onboarding PATCH merge are database behaviour.
      "src/db/migrations/331-users-onboarding.test.ts",
      "src/api/routes/__tests__/onboarding.db.test.ts",
      // The pinned task type on a Talent brief: the nullable column's default and the
      // backfill that fills it from the task's own type. A column default plus a
      // backfill read are schema behaviour, and the suite runs in a scratch schema it
      // drops, so it claims the file here rather than extending the debt ledger.
      "src/db/migrations/333-marketplace-human-brief-pinned-task-type.test.ts",
      // The security-claim column an admin Marketplace sync sets on an existing account: one
      // nullable column, and a rollback that drops it. Same scratch-schema pattern as 331 and 333.
      "src/db/migrations/334-users-security-claim.test.ts",
      // Apps through Composio: the connector-usage idempotency index, the
      // connection and chat-session tables, the catalog long tail and the
      // toolkit key's ON DELETE CASCADE (350)
      // are constraints and joins only real PostgreSQL proves; the routes,
      // the apps service, turn access, the usage reconciler and the broker's
      // apps server read and write those rows in SQL.
      "src/db/migrations/346-usage-connector-usage.test.ts",
      "src/db/migrations/347-apps-connections.test.ts",
      "src/db/migrations/348-apps-chat-sessions.test.ts",
      "src/db/migrations/349-apps-catalog-long-tail.test.ts",
      "src/db/migrations/350-apps-connections-toolkit-cascade.test.ts",
      // App charges keep their payer after the chat is deleted (352).
      "src/db/migrations/352-apps-usage-payers.test.ts",
      // The payer's confirmed batch stores what was asked for beside what was
      // planned (353), so a replayed nonce is compared against the request.
      "src/db/migrations/353-team-plan-changes-requested.test.ts",
      "src/api/routes/__tests__/apps-catalog.db.test.ts",
      "src/api/routes/__tests__/apps-composio-webhook.db.test.ts",
      "src/api/routes/__tests__/apps-connections.db.test.ts",
      "src/apps/__tests__/apps-agent-content.db.test.ts",
      "src/apps/__tests__/apps-turn-access.db.test.ts",
      "src/apps/app-auth-config.db.test.ts",
      "src/monitoring/__tests__/usage-store-connector-usage.db.test.ts",
      "src/api/apps-composition.db.test.ts",
      "src/account-deletion/app-connections.db.test.ts",
      "src/account-deletion/mcp-user-oauth.db.test.ts",
      // A teammate's schedule edited by a team admin never runs on the creator's
      // apps (351): the PATCH and run-now routes, the store's editor column and
      // the fire's message, read back through turn access.
      "src/db/migrations/351-scheduled-runs-instructions-editor.test.ts",
      "src/scheduler/__tests__/schedule-apps-editor.db.test.ts",
      // Drive storage usage (354): the widened type CHECK, the attachment trigger's
      // keyed exception, the per-day unique index and the guarded rollback.
      "src/db/migrations/354-drive-storage-usage.test.ts",
      // Migration 358 is the per-member sibling of 271 on `memberships`: same
      // NULL-means-no-limit default and the same empty-array CHECK, which only a
      // real database can prove.
      "src/db/migrations/358-membership-allowed-agent-models.test.ts",
      // The chosen talent on a Talent brief: the pairing constraint that a brief is
      // either Best match (both columns null) or one real talent (both set), plus the
      // rollback that drops exactly those two columns. Constraint behaviour needs a
      // real schema, and the suite runs in a scratch schema it drops, so it claims
      // the file here rather than extending the debt ledger.
      "src/db/migrations/359-marketplace-human-brief-preferred-talent.test.ts",
      // The outbound shape a brief's first send used: TRUE / FALSE / NULL must stay
      // distinguishable, because the retry of a send that predates preferred_talent_id has to keep
      // omitting that key or the Marketplace hashes a different payload and answers 409. It reads
      // and writes a real column, so it claims the same DB-backed lane.
      "src/db/migrations/363-marketplace-human-brief-sent-talent-shape.test.ts",
      // Migration 362 resets every answered Welcome once and its rollback restores the
      // saved answer. Data rewrite plus rollback is database behaviour, same pattern as 331.
      "src/db/migrations/362-users-onboarding-welcome-reset.test.ts",
      // An owner is never limited by a member list, even one stored before the
      // write cleared it: the readers' SQL ignores it by role, so only real
      // PostgreSQL proves it. Under `src/agent`, which Worker suites skip, so no
      // other lane runs it.
      "src/agent/model-capabilities/__tests__/team-model-allowlist-owner.db.test.ts",
      // Team folder cascades and retention cohorts both read real membership rows.
      "src/__tests__/folders-cascade.test.ts",
    ],
  },
  {
    // Migration 256 gates the custom-proxy connection columns: the
    // connection_kind/proxy_base_url pairing, the https-only scheme rule, and
    // the guarded rollback. Migration 307 backfills the team flag that gates
    // those connections. Both are DB-gated, so the no-database worker lane
    // skips them wholesale and they need a lane that supplies real PostgreSQL.
    // The funding-source usage reports (Studio credits vs personal connection)
    // aggregate real rows, so their DB-gated tests need the same PostgreSQL.
    // Exact paths, not a glob.
    id: "provider-proxy-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "governed_db",
    runner: "linux-pool",
    patterns: [
      "src/db/migrations/256-provider-custom-proxy-connections.test.ts",
      "src/db/migrations/307-team-custom-proxy-flag.test.ts",
      "src/monitoring/__tests__/usage-token-sources.db.test.ts",
      "src/monitoring/__tests__/provider-subscription-usage.test.ts",
      // The Codex usage reader's refresh-token write fence runs against real rows.
      "src/integrations/__tests__/provider-remaining-usage.test.ts",
      "src/integrations/provider-subscription-store.integration.test.ts",
      // The person's account order decides the account on every placement: root turns,
      // sub-agent proxies, admission and Agent Settings' "In use" read the same real rows.
      "src/queue/__tests__/provider-auth-order-gate.db.test.ts",
      "src/sandbox/proxy/__tests__/sandbox-llm-usage-recorder.test.ts",
    ],
  },
  {
    // The unread dot's own instant, read through the real sidebar query. The
    // answer turns on how Postgres treats NULL inside GREATEST, so asserting
    // the SQL text proves nothing — it has to run against a database.
    //
    // Claimed rather than recorded as debt: the guard prescribes claiming for a
    // file that is new rather than pre-existing.
    id: "chat-unread-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "governed_db",
    runner: "linux-pool",
    patterns: [
      "src/api/routes/__tests__/sidebar-unread-content-at.db.test.ts",
      // The route's pure sibling, claimed in the same lane so both halves of
      // the unread answer are proven in one place. It needs no database, but
      // it sits under `src/api`, the area the Worker suites step excludes
      // wholesale, so it ran nowhere before this.
      "src/api/routes/__tests__/sidebar-navigation.test.ts",
      // Shipped migrations whose remaining value is live database behavior or
      // code-to-schema parity. Isolation comes from withTx/savepoints and 059's
      // in-transaction DM fixture purge.
      "src/db/migrations/056-projects-files.test.ts",
      "src/db/migrations/059-default-project-generation-backfill.test.ts",
      "src/db/migrations/136-rag-template-calls-drop-runs-fk.test.ts",
      "src/db/migrations/185-agent-session-provider-health.test.ts",
      "src/db/migrations/249-tasks-engine.test.ts",
      // The partial index the attention lateral reads, pinned to its predicate.
      "src/db/migrations/317-agent-messages-session-attention-index.test.ts",
      // The persisted Recents activity clock: its triggers, backfill and parity
      // with the read-time expression, plus the producer that feeds it.
      "src/db/migrations/322-tasks-last-activity-at.test.ts",
      "src/db/migrations/322-tasks-last-activity-at.locks.test.ts",
      "src/agent/__tests__/instant-read-activity.test.ts",
      // Chat v1 (migrations 391-397, 405): groups, DMs, threads, people messages, run
      // summaries, Needs you, chat push policy and work items. Every file reads and
      // writes real rows (the event bus also real Redis), so it skips in the
      // no-database worker lane; most sit under `src/chat`, `src/tasks` or `src/api`,
      // which no other database-backed lane claims.
      "src/db/migrations/391-chat-conversations.test.ts",
      "src/db/migrations/410-chat-groups-optional-project.test.ts",
      "src/db/migrations/412-chat-message-replies.test.ts",
      "src/db/migrations/450-chat-message-pins.test.ts",
      "src/api/lib/__tests__/removed-group-memberships.db.test.ts",
      "src/api/routes/__tests__/task-read-receipts-chat.db.test.ts",
      "src/chat-agent/timeline.db.test.ts",
      "src/chat-agent/turns.db.test.ts",
      "src/chat/detail.db.test.ts",
      "src/chat/dm.db.test.ts",
      "src/chat/groups-members-people.db.test.ts",
      "src/chat/message-attachments.db.test.ts",
      "src/chat/messages.db.test.ts",
      // DM files (migration 438): private to the DM's members across every project_files reader.
      "src/project-files/__tests__/private-chat-files.db.test.ts",
      "src/chat/sidebar-feed.db.test.ts",
      "src/chat/sidebar-load.db.test.ts",
      "src/events/user-event-bus.db.test.ts",
      "src/api/routes/inbox-routes.test.ts",
      "src/inbox/needs-you.db.test.ts",
      "src/projects/chat-access.db.test.ts",
      "src/projects/legacy-task-lists.db.test.ts",
      "src/push/chat-push-policy.db.test.ts",
      "src/tasks/work-item-changed-publisher.db.test.ts",
      "src/tasks/work-item-start.db.test.ts",
      "src/tasks/work-item-task-list.db.test.ts",
      "src/tasks/work-item-visibility.db.test.ts",
      "src/tasks/work-items.db.test.ts",
      // The `src/api` and `src/agent` files that need PostgreSQL and pass against it
      // (issue #1854 sweep). Each skipped behind `isDbReachable` in every lane, or (the
      // four chat and work-item route files) failed without a database, so none
      // asserted anything in CI. They join this suite because it is the job's last
      // database step: run earlier, inside canonical-project-db, the rows they leave
      // made a later buffer-budget test in joined-team-db
      // (`agent-task-session-versions.db`) read about 12,100 shared buffers against its
      // 10,000 limit in 2 of 4 runs, where it reads about 640 without them.
      // `video-studio-image-upload` clears `video_storage_cleanup_jobs` unfiltered,
      // so a file added after it that needs rows there would need them scoped first.
      "src/api/lib/__tests__/video-clip-sequence-db.test.ts",
      "src/api/middleware/__tests__/session-refresh.db.test.ts",
      "src/api/routes/__tests__/files-workspace-lifecycle.db.test.ts",
      "src/api/routes/__tests__/files-name-taken.db.test.ts",
      "src/api/routes/__tests__/guest-comments.test.ts",
      "src/api/routes/__tests__/import-uploads.test.ts",
      "src/api/routes/__tests__/project-site-lifecycle.db.test.ts",
      "src/api/routes/__tests__/provider-subscription-accounts.composition.test.ts",
      "src/api/routes/__tests__/push-config.test.ts",
      "src/api/routes/__tests__/url-imports.test.ts",
      "src/api/routes/__tests__/video-studio-generation.test.ts",
      "src/api/routes/__tests__/video-studio-image-upload.test.ts",
      "src/api/routes/__tests__/video-studio.test.ts",
      "src/api/routes/chat-agent-routes.test.ts",
      "src/api/routes/chat-core-routes.test.ts",
      "src/api/routes/chat-notify-routes.test.ts",
      "src/api/routes/work-item-routes.test.ts",
      "src/agent/__tests__/chat-context.db.test.ts",
      "src/agent/__tests__/checkpoints.db.test.ts",
      "src/agent/__tests__/task-conversation-context.test.ts",
      "src/agent/__tests__/task-conversation-query.test.ts",
      // The SQL that picks a turn's files and stores its result on the reply, against PostgreSQL.
      "src/agent/__tests__/turn-result-updater.db.test.ts",
      "src/agent/__tests__/unprojected-turn-workspace-compensation.db.test.ts",
      "src/agent/provider-auth/__tests__/runtime-store.test.ts",
    ],
  },
  {
    id: "settlement-bridge",
    workflow: "tests.yml",
    job: "tests-db-a",
    triggerFilter: "governed",
    runner: "linux-pool",
    patterns: [
      // Families, not files: a new member joins CI without editing this list.
      // The `.db.test.ts` members execute here because this step provides the
      // job's own PostgreSQL — everywhere else they skip behind
      // `describe.skipIf(!DB_AVAILABLE)`.
      "src/**/*settlement*.test.ts",
      "src/**/*bridge*.test.ts",
      // Terminal transcript allocation, Stop ownership, and Retry claims need
      // real PostgreSQL; the no-database worker lane cannot prove them.
      "src/agent/__tests__/session.test.ts",
      "src/agent/__tests__/session-retry.test.ts",
      "src/agent/__tests__/session-finalize.db.test.ts",
      // A trial person runs one Agent turn at a time: the claim that admits the
      // turn serializes two concurrent claims of the same person across tasks,
      // and follows the turn's author on a task someone else created. Both are
      // SQL over real sessions, so they need this lane's PostgreSQL.
      "src/agent/__tests__/session-rollout-admission.db.test.ts",
      "src/queue/__tests__/queued-turn-ownership.db.test.ts",
      // A chat's earlier turn a deferral sent behind a later delivery: the real Redis queue
      // hands the later one out first, and it must wait; on real rows the earlier turn could
      // never settle the chat after a newer user row.
      "src/queue/__tests__/earlier-turn-order.db.test.ts",
      // Instant Read beside a running turn: the note's insert after lifecycle rows,
      // into the slot the turn skipped, and never after a stop, over real rows.
      "src/agent/__tests__/instant-read-persist.db.test.ts",
      // A runaway-capped chat holding another chat's post: the real reconciler, worker job
      // handler and terminal store must archive it once and stop re-queuing it, over real rows.
      "src/queue/__tests__/runaway-guard-owed-post-loop.db.test.ts",
      // Which worker owns a running job is a PostgreSQL advisory lock read from pg_locks.
      "src/queue/__tests__/job-ownership-lock.db.test.ts",
      // The Codex account lock reads a dead worker from that pg_locks key and the
      // holder chat's credential copies from provider_auth_selections.
      "src/agent/provider-auth/__tests__/codex-account-lock-probes.db.test.ts",
      // Release overlap: Stop and provider-account revocation cross workers, and /health
      // turns 503 while a worker drains. Both sit under areas the Worker suites step excludes.
      "src/agent/__tests__/remote-stop.test.ts",
      "src/api/routes/__tests__/health.test.ts",
      // A question-card answer is its own queued turn. Whether setup, the reply
      // commit and failure evidence accept that turn row is SQL over the
      // transcript, so these files need the same real PostgreSQL.
      "src/agent/__tests__/skill-bindings.integration.test.ts",
      "src/agent/__tests__/user-profile-context.test.ts",
      "src/queue/__tests__/turn-failure-store.test.ts",
      "src/queue/__tests__/turn-provider-completion.db.test.ts",
      "src/agent/__tests__/answer-turn-readers.db.test.ts",
      // A turn event reaches the chat only after PostgreSQL stored it; a
      // rejected insert shows only on real constraints.
      "src/queue/__tests__/turn-event-persist-before-publish.db.test.ts",
      // A terminal crash must preserve the worker that owns the Stop settlement.
      "src/queue/__tests__/agent-worker-terminal-crash-owner.db.test.ts",
      // Retry with Awesomic credits claims the failed personal turn in one SQL
      // statement; whether it admits each personal source needs real rows.
      "src/api/lib/__tests__/studio-retry-claim.db.test.ts",
      // Asking a question commits the question, its card, the waiting lifecycle and
      // the session/task state in one statement; only real PostgreSQL proves it.
      "src/agent/__tests__/questions.db.test.ts",
      "src/api/routes/__tests__/agent-question.db.test.ts",
      // The brief planner's plan row: two starts at once must leave one plan,
      // and a write that expects the plan to still be in a status must not
      // land on a plan that moved on. Both are real concurrency over a real
      // row, and the plan's own version is compared as text, so only a real
      // PostgreSQL proves them.
      "src/modules/planner/__tests__/brief-plan-repository.db.test.ts",
      // The sites a client names while briefing (#4462): the brand column's
      // compare-and-swap when requests overlap, a lookup that lands after the
      // selection moved on or the build started, and a reload that restores the
      // plan as written. Only real rows prove those.
      "src/agent/brief-planner/__tests__/sites.db.test.ts",
      // A question or answer written on a worker that does not run the live turn must
      // take its seq from that turn; the collision it would cause only shows on real rows.
      "src/agent/__tests__/live-turn-relay.db.test.ts",
    ],
    // ~58 s of disk writes, and the proof only matters when the file bridge changes:
    // it runs in the file-bridge-real-volume suite below, on that suite's own paths on a
    // pull request and always in the nightly backstop.
    except: ["src/sandbox/__tests__/file-bridge-real-volume.test.ts"],
  },
  {
    // External MCP trust-root, OAuth token lifecycles and read-service authorization
    // require real PostgreSQL.
    id: "connect-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "connect_db",
    runner: "linux-pool",
    patterns: [
      "src/connect/hosted/route.db.test.ts",
      "src/connect/l5-services.db.test.ts",
      "src/connect/oauth/routes.db.test.ts",
      "src/connect/services/runs.db.test.ts",
      "src/connect/store.db.test.ts",
      "src/api/__tests__/task-db.test.ts",
      // (src/agent/__tests__/mcp-personal-app-binding.db.test.ts runs in joined-team-db.)
      "src/db/migrations/328-connect-trust-root.db.test.ts",
    ],
  },
  {
    // Account deletion removes rows and then fences storage deletion against
    // surviving references. Its end-to-end fixture is DB-gated and must run
    // with the job's real PostgreSQL rather than silently skipping.
    id: "account-deletion-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "account_deletion_db",
    runner: "linux-pool",
    // The personal GitHub connection's migration rides this lane: its table is
    // deleted with the account, and its route test (the OAuth callback refusing a
    // token for an account being deleted) needs the same real PostgreSQL. Content reports ride it too: a deleted user's
    // filed, received and reviewed reports are deleted with the account, and so
    // are the creator blocks it made or received, and the dream's safety
    // reports about the account, its screen cursor, and its queued safety
    // candidates. The safety screen's own DB fixture rides the same lane.
    // In-app browser data rides it too: a deleted account's browser profiles,
    // history and logins go with it, and the login store, member cleanup and
    // Keychain browser-login routes need the same real PostgreSQL.
    patterns: [
      "src/account-deletion/storage-cleanup.db.test.ts",
      "src/db/migrations/290-user-github-connections.test.ts",
      "src/api/routes/__tests__/user-github-connection.test.ts",
      "src/db/migrations/302-content-reports-and-ai-training.test.ts",
      "src/db/migrations/343-user-blocks-and-agent-message-reports.test.ts",
      // A person's thumbs up / down on a result card: one vote per person and reply, and both parents cascade.
      "src/db/migrations/482-agent-message-feedback.test.ts",
      "src/db/migrations/483-studio-spend-next-steps-source.test.ts",
      // Server model keys outlive the admin who saved them (updated_by goes NULL); the sign-in
      // ledger admits the one-time `./awesomic open` code as its own method.
      "src/db/migrations/496-instance-provider-keys.test.ts",
      "src/db/migrations/497-user-sign-ins-signin-code.test.ts",
      // A comment on a passage of a Markdown document: the quote columns and the CHECK keeping them apart from pins.
      "src/db/migrations/489-agent-task-comments-text-quote-anchor.test.ts",
      "src/browser-store/__tests__/store.db.test.ts",
      "src/browser-store/__tests__/member-cleanup.db.test.ts",
      "src/api/routes/__tests__/keychain-browser-logins.db.test.ts",
      "src/db/migrations/379-browser.test.ts",
      "src/db/migrations/425-openai-ads-leads.test.ts",
      // The Video Studio switch's migration: one seeded-off row, the single-row CHECK, the admin
      // reference that survives the admin's deletion, and the down migration, on real PostgreSQL.
      "src/db/migrations/433-video-studio-settings.test.ts",
      "src/db/migrations/434-ad-conversions.test.ts",
      // The planner's decisions (#4715): one row per first message, every later call
      // appended once, a racing start's decision replaced by the one whose plan landed,
      // the outcome and reason CHECKs, every call's cost, and the down migration, on real
      // PostgreSQL.
      "src/db/migrations/436-planner-decisions.test.ts",
    ],
  },
  {
    // The cursor MCP and Studio ImageGen contracts (issue #1881 closeout):
    // config assembly, registry admission, stdio transport, proxy tokens, the
    // model catalog, and which chat a generated video's file card lands on.
    // Most live under `src/agent/`, which the no-database worker lane excludes
    // wholesale, so before this suite they ran nowhere.
    id: "cursor-mcp-imagegen",
    workflow: "tests.yml",
    job: "tests-db-a",
    triggerFilter: "cursor_media",
    runner: "linux-pool",
    patterns: [
      "src/agent/__tests__/video-artifact-manifest.test.ts",
      // A folder publish copies the whole folder into Files before the site
      // goes live, from both callers: the agent's site tool and the turn-end
      // republish. No database, but under `src/agent/`, so no other lane runs
      // them, and this lane's `src/agent/**` trigger already starts it.
      "src/agent/__tests__/workspace-sync-publish.test.ts",
      "src/agent/capabilities/__tests__/site-management-tool.test.ts",
      // Why each file a folder publish could not copy stayed behind, and its fix.
      "src/agent/capabilities/__tests__/site-publish-folder-incomplete.test.ts",
      // The Figma tool mounts with the turn author's identity, never the chat
      // creator's. No database, under `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/figma-runtime.test.ts",
      // The file card a chat shows for each file its own write tool saves when
      // no host watcher runs (Vercel Sandbox and project-VM turns). No database
      // and no fixed /tmp root, and this lane's `src/agent/**` trigger already
      // starts it.
      "src/agent/__tests__/loop-own-write-file-events.test.ts",
      // The live turn loop end to end against fake providers: event order,
      // abort, Fusion children, provider errors, and that a provider recovers
      // from repeated tool failures without Studio stopping the turn. Each test
      // takes its own `mkdtemp` cwd (a turn writes provider state there), no
      // database, under `src/agent/`, so before this claim it ran nowhere.
      "src/agent/__tests__/loop.test.ts",
      // The run_agent wire contract (including that its whole description,
      // the sub-agent limit first, fits Claude Code's 2048-character cut) and the
      // per-turn handler that enforces those limits, the 20-call one included.
      // Pure and fake providers with per-test `mkdtemp` roots, no database,
      // under `src/agent/`, so before this claim they ran nowhere.
      "src/agent/run-agent/__tests__/contract.test.ts",
      "src/agent/run-agent/__tests__/turn-host.test.ts",
      "src/agent/run-agent/__tests__/run-agent-security.test.ts",
      // An isolated sub-agent's copy: what it leaves out, its size check
      // against the VM disk, one copy at a time per VM, and the cause the
      // parent reads. Fakes and per-test temp roots only, never a fixed /tmp
      // path, so they are safe on this shared runner.
      "src/agent/agent-call/__tests__/workspace-isolation.test.ts",
      // A sub-agent on the person's own proxy: the token never reaches events or
      // errors, its proxy turn closes like a root's (kill switch, stop deadline),
      // and Studio's balance never stops it. Fake providers only, no database.
      "src/agent/agent-call/__tests__/child-provider-auth.test.ts",
      // Agent Fusion proposals that settle while a budget pause, Stop, or failure
      // ends the turn before its parent runs: kept as the turn's reply and
      // combined by the chat's next parent run (#2181). Per-test `mkdtemp`
      // roots; the loader's proof is database-backed, which this step provides.
      "src/agent/__tests__/loop-fusion-pending-synthesis.test.ts",
      "src/agent/agent-call/__tests__/fusion-pending-synthesis.test.ts",
      "src/agent/agent-call/__tests__/fusion-pending-synthesis.db.test.ts",
      // What an isolated sub-agent is told about its caller's paths: where the
      // copy lives and which caller roots it cannot open. Pure string logic
      // under `src/agent/`, so no other lane runs it.
      "src/agent/agent-call/__tests__/child-location-note.test.ts",
      "src/agent/__tests__/turn-touched-files.test.ts",
      "src/agent/__tests__/event-registry.test.ts",
      "src/agent/__tests__/questions.test.ts",
      "src/agent/__tests__/live-turn-relay.test.ts",
      "src/agent/__tests__/turn-start.test.ts",
      // Next-turn question settlement uses isolated temp roots, so it can run
      // in this no-database agent lane rather than the fixed-root loop suite.
      "src/agent/__tests__/loop-next-turn-question-close.test.ts",
      "src/agent/__tests__/next-turn-question-close.test.ts",
      // What the runtime digest tells an agent about jq, bc, rsync, the PDF
      // tools and gh, and the GitHub line that goes with it. Both are
      // pure — no database, no /tmp writes — and both sit under `src/agent/`,
      // which Worker suites excludes wholesale, so no other lane runs them.
      "src/agent/__tests__/runtime-capabilities.test.ts",
      "src/agent/providers/__tests__/git-credential-env.test.ts",
      // Which "whose connection" mark a shared-chat tool call gets, gh included.
      // Pure, under `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/personal-connection-use.test.ts",
      // Delegated agents run on the model the user picked: no shipped agent
      // pins one, and the Codex launch carries the selection. Pure config
      // reads — no database, no fixed /tmp root — under `src/agent/`, so no
      // other lane runs it.
      "src/agent/subagents/__tests__/canonical-agent-model-inheritance.test.ts",
      // Studio's specialists reach every provider through the channel its
      // pinned CLI reads: Codex agent-role TOML in CODEX_HOME (also through a
      // personal turn's per-turn home), Cursor's root-prompt roster (#3888).
      // Per-run `mkdtemp` roots, no database, under `src/agent/`, so no other
      // lane runs them.
      "src/agent/subagents/__tests__/specialist-delivery.test.ts",
      "src/agent/providers/codex/__tests__/personal-sessions.test.ts",
      "src/agent/provider-auth/__tests__/personal-resume.test.ts",
      "src/agent/providers/__tests__/sandbox-imagegen-stdio.test.ts",
      "src/agent/providers/__tests__/provider-output-resent-launch.test.ts",
      // The Codex file cards for a Vercel Sandbox turn: which written files the
      // turn reports, checked inside the sandbox where they live. No database,
      // and they sit under `src/agent/providers/` like the provider files above,
      // so this lane's `src/agent/**` trigger already starts it.
      "src/agent/providers/codex/__tests__/event-mapper.test.ts",
      "src/agent/providers/codex/__tests__/sandbox-file-writes.test.ts",
      // How a personal provider failure reaches the person: sanitized text,
      // the first classified failure of a turn, and the reset time a Claude
      // limit carries. No database, under `src/agent/`, so no other lane runs it.
      "src/agent/provider-auth/__tests__/failure-classifier.test.ts",
      // The loop end of the same limit: the reset time reaches the turn error.
      // Per-run `mkdtemp` root, no database, under `src/agent/`.
      "src/agent/__tests__/loop-provider-limit.test.ts",
      // Whether the Codex CLI already reported its own end. It must agree with
      // the mapper about retry notices, or a CLI that dies after a reconnect
      // ends the chat with no error. Same reason: no database, under `src/agent/`.
      "src/agent/providers/codex/__tests__/cli-terminal-state.test.ts",
      // A Codex CLI stdout line Studio cannot read (a cut record, plain text)
      // never fails the turn on either classic lane, and only its count reaches
      // the log. Fake sandbox and stubbed host spawn with a per-run `mkdtemp`
      // root, no database, under `src/agent/`.
      "src/agent/providers/codex/__tests__/cli-stdout-lines.test.ts",
      // The thin core's JSONL framing over the same line reader: a cut record
      // is counted, never handed to its diagnostics. Pure, under `src/agent/`.
      "src/agent/providers/codex/__tests__/thin-stream-parser.test.ts",
      // The custom-connection block Studio hands the Codex CLI (retries and the
      // stream idle timeout). Same reason: no database, under `src/agent/`.
      "src/agent/providers/codex/__tests__/tool-config.test.ts",
      // Saved team skills stay out of the Codex CLI's own skill list (no
      // "failed to load skill" error per turn): materializes the catalog into
      // a per-run `mkdtemp` root and runs the pinned Codex CLI offline on it.
      // No database, under `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/saved-skill-catalog-native-discovery.test.ts",
      // How saved skills are written into each provider tree and the private
      // catalog (frozen versions, cleanup, fencing). Per-run `mkdtemp` roots,
      // no database, under `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/runtime-manual-skill-materialization.test.ts",
      "src/agent/__tests__/loop-provider-retry-notice.test.ts",
      // The transcript's "where this ran" line, once per turn: Cursor's launch
      // and native-session lifecycles, and the auth lifecycle followed by the
      // init summary for every subscription provider and auth source, must
      // name the runtime on the first running lifecycle only. Per-run `mkdtemp`
      // root, no database, under `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/loop-runtime-provenance.test.ts",
      "src/agent/__tests__/loop-turn-failure-cause.test.ts",
      // How a Claude background shell or Task ends in the live loop: a shell
      // that fails or is stopped closes without a failed-subagent row, and a
      // background Task's end releases its tool calls. Per-run `mkdtemp` root,
      // no database, under `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/loop-background-task.test.ts",
      // The turn's keychain masks: every value masked in the error and Sentry,
      // chat masking all but plain-setting names (a short password included).
      // Fake provider, nothing written under its cwd; `src/agent/` runs nowhere else.
      "src/agent/__tests__/loop-keychain.test.ts",
      // The sandbox CLI's specialist roster reaches it as a file path, so a
      // roster past Linux's 128 KiB per-argument limit (a Video Studio canvas
      // turn) still launches: the adapter's launch script replayed through a
      // real `sh` and a stub CLI. Per-run `mkdtemp` root, no database, under
      // `src/agent/`, so no other lane runs it.
      "src/agent/providers/claude/__tests__/sandbox-agents-launch.test.ts",
      // The rest of the Claude adapter's pure helpers: which models take an
      // effort setting, the subagent roster the sandbox CLI gets, a failed
      // subagent's cause line, the thin-core stream framing, the workspace
      // file-path guard, and the 5-hour/weekly usage windows. No file writes,
      // env changes or module mocks, no database, under `src/agent/`, so no
      // other lane runs them.
      "src/agent/providers/claude/__tests__/model-policy.test.ts",
      "src/agent/providers/claude/__tests__/sandbox-agents.test.ts",
      "src/agent/providers/claude/__tests__/subagent-failure-cause.test.ts",
      "src/agent/providers/claude/__tests__/tool-allowlist.test.ts",
      "src/agent/providers/claude/__tests__/usage-windows.test.ts",
      "src/agent/providers/opencode/__tests__/adapter.test.ts",
      // The OpenCode spawn env and its OpenRouter broker config (base URL,
      // token, inline model, the small model pinned to the turn model). Pure
      // config assembly — no database, no /tmp — under `src/agent/`, so no
      // other lane runs it.
      "src/agent/providers/opencode/__tests__/sandbox-env.test.ts",
      // Provider-auth turn lifecycle: the account turn mode of each
      // subscription provider (concurrent Claude turns on one account, the
      // exclusive Codex lock) and lease/authority release order. Pure mocks —
      // no database, no real /tmp — under `src/agent/`, so no other lane runs it.
      "src/agent/provider-auth/__tests__/runtime.test.ts",
      // The Codex account lock after its worker dies mid-turn: who may take it
      // over on host, Vercel and DigitalOcean, and two real turns through the
      // runtime with a crash between them. Pure fakes, under `src/agent/`, so
      // no other lane runs them.
      "src/agent/provider-auth/__tests__/codex-lock.test.ts",
      "src/agent/provider-auth/__tests__/codex-crash-recovery.test.ts",
      // Writing a personal login copy into a chat's temp root on host, Vercel and
      // DigitalOcean, including what a crashed turn left there. Per-run `mkdtemp`
      // roots and fake sandboxes, under `src/agent/`, so no other lane runs it.
      "src/agent/provider-auth/__tests__/materializer.test.ts",
      "src/sandbox/__tests__/proxy-tokens.test.ts",
      "src/tools/__tests__/cursor-imagegen-stdio.test.ts",
      "src/tools/imagegen/__tests__/model-catalog.test.ts",
      // The playbook as the planner harness reads it (#4715): the approved table,
      // the design task types and their hints, the remix's own topics. Pure,
      // under `src/agent/`, so no other lane runs it.
      "src/agent/brief-planner/__tests__/planner-catalog.test.ts",
      // The brief planner's live behaviour the harness keeps (#4715): the url card,
      // the website never asked with a URL or a saved brand, the remix and its
      // template title, the title cap. Pure, under `src/agent/`, so no other lane runs it.
      "src/agent/brief-planner/__tests__/planner-regressions.test.ts",
      // How far a planning task's questions have gone, for the My tasks card (AWE-246).
      "src/agent/brief-planner/__tests__/planning-progress.test.ts",
      // Whose site a URL is (#4462): own, reference or ask; normalization and
      // dedupe; which site is looked up; the labels in the composed brief. Pure.
      "src/agent/brief-planner/__tests__/site-intent.test.ts",
    ],
  },
  {
    // The no-database `src/agent` unit files that no lane ran (issue #1854 sweep).
    // `Worker suites` excludes the whole `agent` area because its remaining
    // unclaimed files are red, pollute shared process state, bind fixed ports, or
    // require unavailable CLIs/credentials. These files are not among them: each passed under CI conditions with a
    // read-only /tmp (measured on Bun 1.3.9, scrubbed env, umask 077). They need no
    // database, and they cannot join a database-backed suite: run beside one, they
    // break an existing file in it (`site-management-tool`). Alone in one process
    // they are green.
    //
    // Exact paths, not area globs: a glob would also pull in the files that are red
    // on main and the files other suites already run. The `src/agent` files this
    // sweep measured and still leaves out, each skips on this runner and the
    // executed-tests assert refuses a skip (issue #1854):
    //   - `thin-skill-inventory`: its runtime preflight case needs the pinned Claude
    //     CLI and skips without it;
    //   - `workspace-watch`: `watchWorkspace` needs recursive `fs.watch`, which only
    //     darwin and win32 provide, so all five cases skip on Linux;
    //   - opencode `adapter-sandbox-e2e.live`: a manual run that needs the opencode CLI.
    //
    // Codex `sandbox-e2e` is credential-free unit coverage and is claimed here.
    //
    // The trigger is path-based: a change only outside `src/agent`, `src/sandbox` and
    // `src/tools` that breaks one of these files does not start the step (#4317).
    //
    // `cross-worker-redis.integration` is the one non-unit file: it needs Redis, which
    // the job starts before this step, so here it executes instead of skipping.
    id: "agent-unit",
    workflow: "tests.yml",
    job: "tests-db-a",
    triggerFilter: "cursor_media",
    runner: "linux-pool",
    patterns: [
      "src/agent/__tests__/agent-filesystem-policy-builder.test.ts",
      "src/agent/__tests__/agent-tool-credentials.test.ts",
      "src/agent/__tests__/app-runtime-mcp-gate.test.ts",
      "src/agent/__tests__/artifact-context.test.ts",
      "src/agent/__tests__/artifact-finalization.test.ts",
      "src/agent/__tests__/artifact-discovery.test.ts",
      "src/agent/__tests__/artifacts-gc.test.ts",
      "src/agent/__tests__/artifacts-gc-daemon-single-flight.test.ts",
      "src/agent/__tests__/budget-pause-snapshot.test.ts",
      "src/agent/__tests__/budget-question.test.ts",
      "src/agent/__tests__/chat-context-cleanup.test.ts",
      "src/agent/__tests__/chat-context-paths.test.ts",
      "src/agent/__tests__/chat-event-bus.test.ts",
      "src/agent/__tests__/chat-recap.test.ts",
      "src/agent/__tests__/checkpoints.test.ts",
      "src/agent/__tests__/claude-provider-session-policy.test.ts",
      "src/agent/__tests__/dev-server-config.test.ts",
      // Binds fixed ports 51235-51245: a second copy on the same host makes its stop
      // case hang for 30s, so it must not also join a parallel suite.
      "src/agent/__tests__/dev-server.test.ts",
      "src/agent/__tests__/directory-fd-exclusive-write.test.ts",
      "src/agent/__tests__/directory-fd.test.ts",
      "src/agent/__tests__/duplicate-task.test.ts",
      "src/agent/__tests__/events.test.ts",
      "src/agent/__tests__/execution-profile.test.ts",
      "src/agent/__tests__/finalized-workspace-side-effects.test.ts",
      "src/agent/__tests__/font-face-css.test.ts",
      "src/agent/__tests__/generation-floor-fixtures.test.ts",
      "src/agent/__tests__/installed-agent-tools-prompt.test.ts",
      "src/agent/__tests__/instant-read.test.ts",
      "src/agent/__tests__/interrupts.test.ts",
      "src/agent/__tests__/legacy-backfill.test.ts",
      "src/agent/__tests__/loop-git-config-sanitize.test.ts",
      "src/agent/__tests__/loop-git-credential-redaction.test.ts",
      "src/agent/__tests__/mcp-manifest.test.ts",
      "src/agent/__tests__/mcp-mention-prompt.test.ts",
      "src/agent/__tests__/mcp-permissions.test.ts",
      "src/agent/__tests__/mcp-runtime-merge.test.ts",
      "src/agent/__tests__/message-delta-throttle.test.ts",
      "src/agent/__tests__/message-execution-context.test.ts",
      "src/agent/__tests__/mime-detect.test.ts",
      "src/agent/__tests__/mounted-mcp-server-keys.test.ts",
      "src/agent/__tests__/orphan-session-recovery.test.ts",
      "src/agent/__tests__/preflight-question.test.ts",
      "src/agent/__tests__/presentation-render-fit.test.ts",
      "src/agent/__tests__/project-chat-context.test.ts",
      "src/agent/__tests__/project-git-config-sanitize.test.ts",
      "src/agent/__tests__/project-ignore-default.test.ts",
      "src/agent/__tests__/project-ignore-hint.test.ts",
      "src/agent/__tests__/prompt-attachments.test.ts",
      "src/agent/__tests__/prompt-skill-bindings.test.ts",
      "src/agent/__tests__/provider-run-record-error.test.ts",
      "src/agent/__tests__/race-harness.test.ts",
      "src/agent/__tests__/route-facts.test.ts",
      "src/agent/__tests__/runtime-provenance.test.ts",
      "src/agent/__tests__/site-publish-failure-observability.test.ts",
      "src/agent/__tests__/skill-bindings.test.ts",
      "src/agent/__tests__/stale-session-context.test.ts",
      "src/agent/__tests__/studio-docs-mcp-gate.test.ts",
      "src/agent/__tests__/studio-voice-prompt.test.ts",
      "src/agent/__tests__/task-conversation-tool-groups.test.ts",
      "src/agent/__tests__/task-engine.test.ts",
      "src/agent/__tests__/task-status-sync.test.ts",
      "src/agent/__tests__/title-generator.test.ts",
      "src/agent/__tests__/title-updater.test.ts",
      "src/agent/__tests__/transcript-media.test.ts",
      // The result card under a reply and its "what next" buttons: building the result, storing it
      // on the reply, the next-step model call. No database (stubbed pool); under `src/agent/`, which
      // the Worker suites lane excludes, so they ran in no lane before this entry.
      "src/agent/__tests__/turn-next-steps.test.ts",
      "src/agent/__tests__/turn-prompt-inputs.test.ts",
      "src/agent/__tests__/turn-result.test.ts",
      "src/agent/__tests__/turn-timing.test.ts",
      "src/agent/__tests__/turn-unfinished-tools.test.ts",
      "src/agent/__tests__/usage-accumulator.test.ts",
      "src/agent/__tests__/video-selection-context.test.ts",
      "src/agent/__tests__/workspace-dedup.test.ts",
      "src/agent/__tests__/workspace.test.ts",
      "src/agent/__tests__/workspace-file-limits.test.ts",
      "src/agent/__tests__/workspace-pdf-preview.test.ts",
      "src/agent/__tests__/workspace-prompt-keychain.test.ts",
      "src/agent/__tests__/workspace-pull-truncation-notice.test.ts",
      "src/agent/__tests__/workspace-seed-file.test.ts",
      "src/agent/__tests__/workspace-seed-listing.test.ts",
      "src/agent/__tests__/workspace-seed-paths.test.ts",
      "src/agent/__tests__/workspace-seed-state.test.ts",
      "src/agent/__tests__/workspace-seed-transition.test.ts",
      "src/agent/__tests__/workspace-skill-files.test.ts",
      "src/agent/__tests__/workspace-sync-empty-file.test.ts",
      "src/agent/__tests__/workspace-sync-matrix.test.ts",
      "src/agent/__tests__/workspace-upload-deletion-notice.test.ts",
      "src/agent/agent-call/__tests__/agent-call-contract.test.ts",
      "src/agent/agent-call/__tests__/agent-tags.test.ts",
      "src/agent/agent-call/__tests__/fusion-keychain-exclusion.test.ts",
      "src/agent/agent-call/__tests__/model-selection.test.ts",
      "src/agent/capabilities/__tests__/artifact-planning.test.ts",
      "src/agent/capabilities/__tests__/browser-tabs-tool.test.ts",
      "src/agent/capabilities/__tests__/metadata.test.ts",
      "src/agent/capabilities/__tests__/remotion-video.test.ts",
      "src/agent/capabilities/__tests__/skill-parity.test.ts",
      "src/agent/capabilities/__tests__/skill-tool.test.ts",
      "src/agent/capabilities/__tests__/skill-paths-resolve-from-cwd.test.ts",
      "src/agent/capabilities/__tests__/video-studio-tool.test.ts",
      "src/agent/capabilities/__tests__/video-tool-gating.test.ts",
      // The Admin -> Infra Video Studio switch across the four providers' tool and prompt surfaces.
      // It sits under `src/agent/`, which the no-database worker lane excludes wholesale.
      "src/agent/capabilities/__tests__/video-studio-switch.test.ts",
      "src/agent/compaction/__tests__/auto-compact-trigger.test.ts",
      "src/agent/compaction/__tests__/compaction-prompt.test.ts",
      "src/agent/compaction/__tests__/compaction-service.test.ts",
      "src/agent/compaction/__tests__/context-window-catalog-parity.test.ts",
      "src/agent/compaction/__tests__/continuity-projection.test.ts",
      "src/agent/compaction/__tests__/summarize-transcript.test.ts",
      "src/agent/provider-auth/__tests__/custom-proxy-rejection.test.ts",
      "src/agent/provider-auth/__tests__/failure-classifier-cli-strings.test.ts",
      "src/agent/provider-auth/__tests__/materialization-marker.test.ts",
      "src/agent/provider-auth/__tests__/metrics.test.ts",
      "src/agent/provider-auth/__tests__/model-toggles.test.ts",
      "src/agent/provider-auth/__tests__/provider-env.test.ts",
      "src/agent/provider-auth/__tests__/provider-network-policy.test.ts",
      "src/agent/provider-auth/__tests__/s1-fixture-shape.test.ts",
      "src/agent/provider-auth/__tests__/selection.test.ts",
      "src/agent/providers/__tests__/cli-turn.test.ts",
      "src/agent/providers/__tests__/cumulative-usage-delta.test.ts",
      "src/agent/providers/__tests__/custom-proxy-env.test.ts",
      "src/agent/providers/__tests__/filesystem-confinement.test.ts",
      "src/agent/providers/__tests__/git-credential-env-parity.test.ts",
      "src/agent/providers/__tests__/host-process-lifecycle.test.ts",
      "src/agent/providers/__tests__/provider-cli-run-diagnostics.test.ts",
      "src/agent/providers/__tests__/provider-cli-run-empty-stderr-matrix.test.ts",
      "src/agent/providers/__tests__/provider-output-adapters.test.ts",
      "src/agent/providers/__tests__/provider-output-spawn-parity.test.ts",
      "src/agent/providers/__tests__/provider-state-paths.test.ts",
      "src/agent/providers/__tests__/sandbox-cli-diagnostics.test.ts",
      "src/agent/providers/__tests__/tool-failure-identity.test.ts",
      "src/agent/providers/codex/__tests__/adapter.test.ts",
      "src/agent/providers/codex/__tests__/incomplete-completion-probe.test.ts",
      "src/agent/providers/codex/__tests__/sandbox-e2e.test.ts",
      "src/agent/providers/codex/__tests__/sandbox-cli-turn.test.ts",
      "src/agent/providers/opencode/__tests__/adapter-sandbox.test.ts",
      "src/agent/providers/opencode/__tests__/interrupt-guards.test.ts",
      "src/agent/providers/opencode/__tests__/mcp-config.test.ts",
      "src/agent/providers/opencode/__tests__/sandbox-cli-turn.test.ts",
      "src/agent/run-agent/__tests__/cross-worker-redis.integration.test.ts",
      "src/agent/run-agent/__tests__/cross-worker.test.ts",
      "src/agent/run-agent/__tests__/run-agent-loop.test.ts",
      "src/agent/run-agent/__tests__/shared-tree-changes.test.ts",
      "src/agent/run-agent/__tests__/shared-tree-child-authority.test.ts",
      "src/agent/subagents/__tests__/capability-loader.test.ts",
    ],
  },
  {
    // The workspace-rollout fence claim exclusion (issue #2203): fig-parse's
    // queue reads and the tombstone retention sweep both step over projects
    // the migration-196 admission trigger would refuse, and both suites prove
    // that against the REAL trigger rather than a mock of it. That makes them
    // `.db.test.ts`, which the no-database worker lane skips wholesale — so
    // before this entry the only proof for a production starvation fix ran
    // nowhere, which is precisely what this manifest exists to prevent.
    //
    // Exact paths, not a family glob: the exclusion is one narrow contract
    // between two callers and one trigger, not an open-ended surface, and a
    // glob here would be a pattern with nothing to match the day either file
    // is renamed.
    id: "workspace-rollout-fence",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "rollout_fence",
    runner: "linux-pool",
    patterns: [
      "src/figma/fig-parse-worker-rollout-fence.db.test.ts",
      "src/project-files/__tests__/project-file-retention-rollout-fence.db.test.ts",
      "src/workspace-rollout/__tests__/workspace-project-rollout-apply.db.test.ts",
      "src/workspace-rollout/__tests__/workspace-project-rollout-state.test.ts",
    ],
  },
  {
    // The per-task `impacted_tasks` dedupe on the admin errors summary
    // (issue #2210) and the error-cause regex fixtures (#1870). Real-Postgres
    // coverage, split into its own file rather than folded into the existing
    // mixed mock/DB `admin-errors.test.ts` so it gets its own registered suite
    // instead of silently never running the way the settlement/bridge suites
    // did before issue #1864. The admin VM tab's window query rides along: the
    // same admin turn definition, against real lifecycle rows.
    id: "admin-errors-db",
    workflow: "tests.yml",
    job: "tests-db-a",
    triggerFilter: "admin_errors_db",
    runner: "linux-pool",
    patterns: [
      // Facts rows may hold Marketplace sources without a plans read (#4920).
      "src/db/migrations/__tests__/admin-account-facts-sources-without-plans.test.ts",
      "src/db/migrations/__tests__/admin-user-activity-cache.test.ts",
      "src/shared/__tests__/like-escape.test.ts",
      // Admin Operations (#4484): the operation records table, one execution per idempotency key
      // with redacted outcomes, the history route's guard and paging, against real PostgreSQL;
      // and the route's mount through server.ts (under `api`, which the worker lane skips).
      "src/db/migrations/420-admin-operations.test.ts",
      "src/modules/projects/__tests__/project-repository-plans.db.test.ts",
      // One Projects metrics request holds at most two connections and six statements.
      "src/modules/projects/__tests__/project-metrics-concurrency.db.test.ts",
      "src/modules/tasks/__tests__/task-repository-plans.db.test.ts",
      // One metrics request holds at most two connections and six statements.
      "src/modules/tasks/__tests__/task-metrics-concurrency.db.test.ts",
    ],
  },
  {
    // Chat-attachment upload durability (issue #2209). The suite proves that a
    // workspace scan skips an upload that was never durably projected and
    // still throws for one that WAS projected and lost its version row. Both
    // halves need a real PostgreSQL — the upload pipeline, the projection, and
    // the ON DELETE SET NULL that produces the dangerous shape are all
    // database behaviour — so the file is a `.db.test.ts` and would skip
    // silently in the no-database Worker suites lane.
    //
    // Its mocked sibling runs here for the opposite reason: it needs no
    // database at all, but it lives under `src/agent/`, which the Worker
    // suites lane excludes wholesale (`excluded_areas='agent api'`), and it
    // matches neither Policy-contract glob — so it executed in no lane. It
    // holds the unit-boundary regressions for
    // `restoreUnownedTouchedWorkspaceFiles`, the skip-vs-throw decision the
    // `.db.test.ts` above proves end to end against real PostgreSQL.
    id: "workspace-upload-durability",
    workflow: "tests.yml",
    job: "tests-db-a",
    triggerFilter: "workspace_upload_durability",
    runner: "linux-pool",
    patterns: [
      "src/agent/__tests__/workspace-sync-chat-attachment-durability.db.test.ts",
      // A legacy flat-form row (`assets/x.png` in `name`) stays one file for the
      // turn-end sync, the site tool's projection and the site publisher.
      "src/agent/__tests__/workspace-sync-legacy-flat-row.db.test.ts",
      "src/agent/__tests__/workspace-sync-deletions.test.ts",
      // Turn-end sync admission, including a file at any folder depth. No
      // database, but under `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/workspace-sync.test.ts",
      // The project's `ignore` list joins this suite rather than starting a
      // parallel one: it needs the same real PostgreSQL, its files sit under the
      // same `worker-engine/src/agent/**` trigger filter, and the manifest guard
      // then covers it too. The `.db.test.ts` proves a listed path never becomes
      // a project file, an ignored durable row is never tombstoned, and without
      // the entry build output is an ordinary file; the unit files pin the
      // syntax and the one-policy admission.
      "src/agent/__tests__/project-ignore-durability.db.test.ts",
      "src/agent/__tests__/project-ignore-admission.test.ts",
      "src/agent/__tests__/workspace-ignore-rules.test.ts",
      // The per-turn seed reads budget-worth pages, not the whole project: a
      // golden inventory, a 20k-row page count, the Drive fonts-only read, and
      // one canonical row per path when two rows share it (issue #2179).
      "src/agent/__tests__/workspace-seed-listing.db.test.ts",
      // The agent's workspace prompt, including the Drive rule that keeps
      // `.worktrees/` in that same `ignore` list. No database, but under
      // `src/agent/`, so no other lane runs it.
      "src/agent/__tests__/workspace-prompt.test.ts",
      // The temporary-folder rule's wiring (the prompt names the folder the
      // provider's `$TMPDIR` is set from) and its Fusion proposer copy. No
      // database and no files written, but under `src/agent/` like the above.
      "src/agent/__tests__/loop-prompt.test.ts",
      "src/agent/agent-call/__tests__/fusion-synthesis.test.ts",
      "src/db/migrations/276-project-file-upload-chunks.test.ts",
      "src/db/migrations/277-account-deletion-upload-fence.test.ts",
      "src/db/migrations/316-project-folders-parent-index.test.ts",
      // The trash purge clears references to every deleted version through these indexes.
      "src/db/migrations/481-project-file-version-reference-indexes.test.ts",
      "src/project-files/__tests__/upload-chunks.db.test.ts",
    ],
  },
  {
    // Turn-entry route admission (issue #1797). Comment Send-to-AI queued
    // agent turns with no admission at all, so a provider/model/effort
    // selection POST /agent/message refuses could still reach a provider and a
    // Cursor comment turn skipped the feature gate and the monthly spend cap.
    //
    // The suite lives under `src/api/routes/__tests__`, which the Worker
    // suites lane excludes wholesale (`excluded_areas='agent api'`), and it
    // matches neither Policy-contract glob — so without this entry the
    // regression proof for a money-relevant gate would run in no lane, the
    // #1864 failure mode this manifest exists to prevent. It needs no
    // database: every probe is driven through injected fakes.
    //
    // The plan write guard rides here too. A Free member's write is refused at
    // the dispatcher, before any turn is admitted, and its registry walk is a
    // census of the same kind: every write route registered anywhere must be
    // guarded or allow-listed, so a new route in any directory has to start
    // this step. This is the lane whose trigger is the whole worker tree.
    // `route-registry.test.ts` pins the dispatcher hook the guard runs in.
    id: "turn-entry-admission",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "turn_entry_admission",
    runner: "linux-pool",
    patterns: [
      "src/api/routes/__tests__/turn-entry-route-admission.test.ts",
      "src/api/routes/__tests__/agent-question.test.ts",
      // Pins the team-settings route family's shape after it moved out of
      // `server.ts` — the paths, the access levels and the prefix predicates are
      // what the guard census above now discovers those writes through.
      "src/api/routes/team-settings-route-entries.test.ts",
      // The shared admission itself: the team and member model allowlist, Fusion
      // children and an escalated Fusion judge are refused here before any probe.
      // Both files drive admission through injected fakes and sit under
      // `src/api`, which the Worker suites step excludes, so they ran nowhere.
      "src/api/routes/__tests__/agent-message-route-admission.test.ts",
    ],
  },
  {
    // A project chat may not create or restore a whole-tree checkpoint: the tree
    // is the project's shared canonical root, so a restore would wipe what the
    // other chats wrote. The suite lives under `src/api/routes/__tests__`, which
    // the Worker suites lane excludes wholesale, so without this entry the only
    // proof of that refusal runs in no lane. No database: a fake pool and
    // `mkdtemp` roots.
    id: "agent-checkpoint-route",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "agent_checkpoint_route",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/agent-checkpoint.test.ts"],
  },
  {
    // `tasks.status` carries `on_hold`, the column a person parks an agent task on. Two
    // independent allowlists keep that contract: the picklist in `ui/src/api/schemas.ts` and
    // `VALID_TASK_LIST_STATUSES` here. This suite is the worker half, and it lives under
    // `src/api/routes/__tests__`, which the Worker suites lane excludes wholesale
    // (`excluded_areas='agent api'`), so without this entry the proof that `?status=on_hold`
    // reads and `PATCH on_hold` is refused would run in no lane. No database: both are pure
    // validators over injected values.
    id: "tasks-on-hold-wire",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "tasks_on_hold_wire",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/tasks-on-hold-wire.test.ts"],
  },
  {
    // A chat's artifact list: a Drive project lists what Files holds, and a burst
    // of requests from one chat shares one scan instead of starting dozens (on
    // 8 Oct about forty ran at once for one chat and starved the database). The
    // suite lives under `src/api/routes/__tests__`, which the Worker suites lane
    // excludes wholesale, so without this entry it runs in no lane. No database:
    // a fake pool and `mkdtemp` roots.
    id: "agent-artifact-discovery-route",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "agent_artifact_discovery_route",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/agent-artifact-discovery.test.ts"],
  },
  {
    // What a site publish makes public: which files a published folder exposes
    // (never hidden paths or chat attachments), page derivation, path rules and
    // failure reasons; plus the auto-publish that runs after an agent edits a
    // site (incl. a site on its own domain, #3688) and the slug and subdomain
    // helpers it allocates with. These live under `src/api/lib/__tests__`, which
    // the Worker suites lane excludes wholesale, so without this entry the proof
    // that `.env` never goes public runs in no lane. No database: every case
    // drives an injected fake pool.
    id: "site-publish-lib",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "site_publish_lib",
    runner: "linux-pool",
    patterns: [
      "src/api/lib/__tests__/site-publish-*.test.ts",
      "src/api/lib/__tests__/site-app-domain.test.ts",
      "src/api/lib/__tests__/site-project-subdomain.test.ts",
      // The slug derivation a publish depends on lives under the same
      // `src/api/lib/__tests__` the Worker suites lane excludes, so it ran in
      // no lane until it was claimed here.
      "src/api/lib/__tests__/site-slug-helpers.test.ts",
      // Which public address each page's assets publish at, and the refusal when
      // two different files would answer one address. Fake pool, no database.
      "src/api/lib/__tests__/site-auto-publish.test.ts",
    ],
  },
  {
    // The provider-neutral OAuth login ladder (`resolveOAuthCallback`) proven
    // against real PostgreSQL through a synthetic adapter — the pre-account guards
    // (CSRF/state/no-email) and the create/link/refuse decisions against `users` +
    // `user_oauth_identities`. It is a `.db.test.ts` that skips behind
    // `describe.skipIf(!DB_AVAILABLE)` in the no-database Worker suites lane (which
    // also excludes the area), so without this DB-backed suite the ladder proof
    // would run in no lane at all (the #1864 failure mode). Postgres only — Redis
    // and the adapter are injected fakes.
    id: "oauth-core-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "oauth_core_db",
    runner: "linux-pool",
    patterns: ["src/auth/oauth/__tests__/oauth-core.db.test.ts"],
  },
  {
    // Marketplace social login (Studio side of the SSO broker) start flow +
    // adapter surface + route mount. Pure/no-DB (helpers plus the `/start` and
    // pre-account `/callback` paths driven through a Redis fake and an injected
    // exchange fetch), so it needs its own suite: the Worker suites lane excludes
    // the `api` area wholesale, so without this entry these files would run in no
    // lane at all (the #1864 failure mode).
    id: "marketplace-oauth-start",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "marketplace_oauth_start",
    runner: "linux-pool",
    // The direct-provider routes' mount proof rides here for the same reason.
    patterns: [
      "src/api/routes/__tests__/direct-oauth.mount.test.ts",
      "src/api/routes/__tests__/admission-config.test.ts",
    ],
  },
  {
    // Marketplace adapter integration against real PostgreSQL — the real adapter
    // (identity mapping + upstream-provider identity row + provider-mismatch
    // refusal) driven through the neutral core ladder. A `.db.test.ts` that skips
    // behind `describe.skipIf(!DB_AVAILABLE)` in the no-database Worker suites lane
    // (which also excludes the area), so without this DB-backed suite it would run
    // in no lane at all. The exchange fetch is an injected fake — Postgres only.
    id: "marketplace-oauth-callback-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "marketplace_oauth_callback_db",
    runner: "linux-pool",
    // The direct Google/LinkedIn/Facebook callback proof (real auth handlers, faked providers) sits
    // in the same excluded area with the same Postgres-only need.
    patterns: [
      "src/api/routes/__tests__/direct-oauth.db.test.ts",
      "src/api/routes/__tests__/native-login-exchange.db.test.ts",
      "src/auth/oauth/__tests__/email-confirmation.redis.test.ts",
    ],
  },
  {
    // The DB pool acquire-timeout telemetry (issue #2206). It reproduces
    // pg-pool's queued-acquire timeout against a real database, so it is a
    // `.db.test.ts` and skips behind `describe.skipIf(!DB_AVAILABLE)` in the
    // no-database Worker suites lane. Without this entry it would run in no
    // lane at all — the #1864 failure mode this manifest exists to prevent.
    id: "db-pool-acquire",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "db_pool",
    runner: "linux-pool",
    patterns: [
      "src/db/__tests__/pool-acquire-telemetry.db.test.ts",
      // Two workers booting together apply each migration once: the advisory
      // lock only shows against a real PostgreSQL.
      "src/db/__tests__/migrate-lock.db.test.ts",
    ],
  },
  {
    // Gallery publishing's submit, migration, and store contracts need real
    // PostgreSQL because they prove persisted job and publication state. The
    // Worker suites lane selects this area by exclusion but supplies no
    // DATABASE_URL, so before this suite all three files ran in no lane.
    //
    // A Trends copy carries only what a share link of its page could, so the
    // share link's rules ride here too: what stays private beside a shared
    // page (`agent-cwd.test.ts`, DB-gated in part) and how artifacts are
    // served (`artifact-static.test.ts`: the XML sandbox, the any-origin
    // header kept to the owner/admin `gallery-preview/` link). `Worker suites`
    // excludes `api`, so both ran in no lane before.
    id: "gallery-publish-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "gallery_publish_db",
    runner: "linux-pool",
    patterns: [
      "src/gallery-publish/__tests__/*.db.test.ts",
      "src/api/routes/__tests__/agent-cwd.test.ts",
      "src/api/routes/__tests__/artifact-static.test.ts",
      // The gallery routes suite: render targets and their screenshot prefix,
      // plus a clone case that needs real rows. It lives under `src/api`,
      // which the Worker suites lane excludes.
      "src/api/routes/gallery.test.ts",
      // What a public Trend may expose, and the private paths that serve its
      // real files: the public card allow-list, the signed owner/admin preview
      // link, which files the file list names, the mounted Trends routes, the
      // frozen-copy artifact refusal, the cover proxy and Remix/like handlers.
      // All live under `src/api`, so the Worker suites lane runs none of them.
      "src/api/lib/gallery-public-item-query.test.ts",
      "src/api/lib/gallery-preview-token.test.ts",
      "src/api/lib/gallery-file-kind.test.ts",
      "src/api/routes/gallery-social.test.ts",
      "src/api/__tests__/artifact-static-server.test.ts",
      "src/api/__tests__/trends-routes-mounted.test.ts",
      "src/api/__tests__/server-gallery-cover-artifact.test.ts",
      "src/gallery-covers/cleanup.db.test.ts",
      "src/gallery-covers/lifecycle.db.test.ts",
      "src/api/routes/__tests__/gallery-review.db.test.ts",
    ],
  },
  {
    // Auto-compaction decides when a chat's history is summarized away, and it
    // decides it from persisted state: the session's observed context size and
    // the newest compact_boundary row. Both files are DB-gated, so outside a
    // DATABASE_URL lane they skip behind `describe.skipIf` and report green
    // having proven nothing — which is exactly how a trigger that compacted at
    // the wrong size stayed invisible. Claimed as an explicit pair plus the
    // migration that owns the columns.
    id: "compaction-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "compaction_db",
    runner: "linux-pool",
    patterns: [
      "src/agent/compaction/__tests__/auto-compact-trigger.db.test.ts",
      "src/agent/compaction/__tests__/compaction-store.db.test.ts",
      "src/queue/__tests__/agent-worker-auto-compaction.db.test.ts",
      // The manual compaction route's answer when Studio's own provider refuses
      // for money: one typed 503, one Sentry owner, the unspent cooldown given back.
      "src/api/routes/__tests__/agent-compact-route.db.test.ts",
      "src/db/migrations/318-agent-sessions-last-context-tokens.test.ts",
      // Need no database, but join this lane because Worker suites excludes
      // `src/agent` outright: they prove what each provider reports as its
      // context size (Codex's rollout read runs a real script), and without a
      // claim they would run nowhere. Codex's thin-core cases run in their lane.
      "src/agent/providers/codex/__tests__/rollout-context.test.ts",
      "src/agent/providers/claude/__tests__/event-mapper.test.ts",
      "src/agent/providers/opencode/__tests__/event-mapper.test.ts",
    ],
  },
  {
    // AI billing reconcile from the marketplace: one transaction rewrites
    // subscriptions, credit_topups, subscription_payments and the customer id
    // under the quota advisory lock, so only real PostgreSQL proves it. Claimed
    // as a family glob so the next billing DB contract joins automatically.
    id: "billing-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "billing_db",
    runner: "linux-pool",
    patterns: ["src/queue/__tests__/session-cost-guard.db.test.ts"],
  },
  {
    // The canonical-project work landed these four while this branch was
    // open, and the guard added here is what noticed: each imports
    // `isDbReachable`, so outside a lane they skip behind
    // `describe.skipIf(!DB_AVAILABLE)` and report green having asserted
    // nothing.
    //
    // Claimed rather than recorded as debt, because the ledger sits at
    // exactly its own ceiling (187) and that ceiling may only fall.
    // Claiming is also what the guard prescribes for a file that is new
    // rather than pre-existing.
    //
    // Exact paths, not a glob: a glob must appear verbatim in the trigger
    // paths, and these four sit in four different directories.
    id: "canonical-project-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "governed_db",
    runner: "linux-pool",
    patterns: [
      // Session-driven task status writes and the turn-start fence: session finalize's
      // compare-and-set on the turn a worker picked up, plus the guard that lets a turn settle
      // only over `running`.
      "src/agent/__tests__/session-finalize.test.ts",
      // (session-finalize.db.test.ts and session-retry.test.ts run in settlement-bridge, on
      // the same trigger: one run each.)
      // Chat-context startup and deletion: a file or folder in the project's own
      // chat-context directory never stops a chat, while an old chat still relocates and every
      // delete still cleans up. Temporary directories, no database — here because
      // `Worker suites` skips `agent` and `api` wholesale.
      "src/agent/__tests__/chat-context.test.ts",
      "src/api/routes/__tests__/tasks-delete.test.ts",
      "src/api/routes/__tests__/agent-comments.test.ts",
      "src/api/routes/__tests__/comments-send-as-message.test.ts",
      "src/api/routes/__tests__/imports.test.ts",
      "src/api/routes/__tests__/tasks-delete.db.test.ts",
      // The .fig upload parser: project-file rows plus project events through real Redis.
      // Its trigger already starts Redis in this job and covers `src/figma/**`.
      "src/figma/fig-parse-worker.test.ts",
      // The My Tasks column guard and move route (the move reuses the Stop lifecycle).
      "src/api/__tests__/task-home-column.test.ts",
      // The Stop route, mounted beside its handler, and the move route mounted beside its own.
      "src/api/routes/__tests__/agent-v2-routes.test.ts",
      "src/api/routes/__tests__/agent-task-move.db.test.ts",
      // A new chat in a project whose row is locked answers PROJECT_BUSY within the
      // deadline, and a retried submit with the same Idempotency-Key reuses its draft.
      "src/api/routes/__tests__/tasks-create.db.test.ts",
      // The whole teammate flow against real rows: add-to-project, the assignee's Recents and
      // sidebar, Done/Reopen, people notes (seq order, no turn, same-key replay) and the roster.
      "src/api/routes/__tests__/teammate-task-flow.db.test.ts",
      "src/notifications/__tests__/task-followers.db.test.ts",
      "src/push/__tests__/web-push-delivery-store.db.test.ts",
      "src/db/migrations/375-push-deliveries-mention-event.test.ts",
      // A view-only member leaves and reads comments but cannot send them to the agent.
      "src/api/routes/__tests__/agent-comments-edit-access.db.test.ts",
      // On a publicly shared preview, a signed-in visitor outside the project sees and
      // extends only their own comments, and Send to AI marks theirs as from outside.
      "src/api/routes/__tests__/session-comments.test.ts",
      "src/api/lib/__tests__/comment-outsiders.db.test.ts",
      "src/api/lib/__tests__/comment-prompt.test.ts",
      // Removing a project member stops the project's preview and forgets it even
      // when the project VM sleeps; a failed stop fails the removal. Fake pool, no
      // database — it rides this lane because `Worker suites` skips `api` wholesale.
      "src/api/lib/__tests__/evict-removed-member-chats.test.ts",
      // Slack/Ordinal/Figma connect callbacks store a provider token only for the
      // signed-in user who started the flow; the mounted server (and its v2 route
      // mounts) refuses a session-less callback. Fakes, no database — here because
      // `Worker suites` skips `api` wholesale.
      "src/api/routes/__tests__/mcp-oauth.test.ts",
      "src/api/routes/__tests__/figma-oauth.test.ts",
      "src/api/__tests__/server-v2-cutover.test.ts",
      // Public Site host routing and serving: canonical sites-base-domain hosts serve,
      // legacy-site-domain hosts never resolve to a Site. Fakes plus one
      // real-Postgres resolution suite; `Worker suites` skips `api` wholesale.
      "src/api/lib/__tests__/site-domain-helpers.test.ts",
      "src/api/routes/__tests__/site-app-proxy.test.ts",
      "src/api/routes/__tests__/sites-helpers-public-serving.test.ts",
      "src/api/routes/__tests__/sites-helpers-public-serving.db.test.ts",
      // Path links (`/s/<slug>/` on the app host without the Site wildcard): parsing,
      // members-only access with the per-viewer capability segment, and a real
      // Chromium proving a published page cannot read the app's storage or call it.
      "src/api/lib/__tests__/site-path-links.test.ts",
      "src/api/routes/__tests__/sites-helpers-path-links.test.ts",
      "src/api/routes/__tests__/sites-path-isolation.browser.test.ts",
      // Two folder pages with same-named assets publish and serve under their own
      // folder address (`/x` 308s to `/x/`), through real Postgres end to end.
      "src/api/lib/__tests__/site-folder-pages.db.test.ts",
      // A folder publish with a flat-form twin of one file: the newer folder copy
      // publishes, a newer flat twin refuses (real Postgres write times).
      "src/api/lib/__tests__/site-folder-publish-twins.db.test.ts",
      // A folder's somic.site.json: parsed once at publish, stored on the publish,
      // and read by the public server for its 404 page, SPA fallback and folder index.
      "src/api/lib/__tests__/site-config.test.ts",
      "src/api/lib/__tests__/site-config.db.test.ts",
      // Renaming a site's free link moves the subdomain atomically, against real PostgreSQL.
      "src/api/lib/__tests__/site-project-subdomain-rename.db.test.ts",
      // Who can open an Awesomic-subdomain site: the column's default, CHECK and
      // rollback need real PostgreSQL, next to the serving suite that reads it.
      "src/db/migrations/369-sites-platform-access.test.ts",
      // Platform-wide metrics and queue counts answer platform admins only, and a
      // run's page list (manifest) checks the run's artifact access first. Fakes, no
      // database — here because `Worker suites` skips `api` wholesale.
      "src/api/__tests__/server-operational-handlers.test.ts",
      "src/api/__tests__/server-artifact-manifest-access.test.ts",
      // Cross-team project collaborators: access, revocation and billing actor.
      "src/api/routes/__tests__/cross-team-collaborator.db.test.ts",
      // Removing a team member ends their roles in the team's projects, created ones
      // included, deletes their shares and stops their chats there.
      "src/api/routes/__tests__/team-member-removal.db.test.ts",
      // (The seat booking before the delete transaction, team-settings.test.ts, runs in
      // joined-team-db: the same trigger, so one run.)
      // The same rule seen from every surface a collaborator working from another
      // current team reaches: project files, canvas, design-md, Figma, folders,
      // sites, skills, favorites, comments, transcripts, audio and
      // previews. No other lane runs these (`Worker suites` skips `api`).
      "src/api/__tests__/server-artifact-access.test.ts",
      "src/api/middleware/require-owner.viewer.test.ts",
      "src/api/routes/__tests__/agent-audio-transcription.test.ts",
      "src/api/routes/__tests__/agent-task-conversation.test.ts",
      // A big chat's first history page stays small and readable, and one tool group's
      // full rows load by seq range: real rows through the real loader and routes.
      "src/api/routes/__tests__/agent-task-conversation-big-chat.db.test.ts",
      "src/api/routes/__tests__/agent-session-messages.test.ts",
      // The history page's pure projection and tool-group building. No database, but
      // `Worker suites` skips `agent`, so this lane runs it next to its route.
      "src/agent/__tests__/task-conversation-display.test.ts",
      "src/api/routes/__tests__/canvas-items.test.ts",
      "src/api/routes/__tests__/design-md.test.ts",
      "src/api/routes/__tests__/figma.test.ts",
      "src/api/routes/__tests__/folders.test.ts",
      "src/api/routes/__tests__/project-favorites.test.ts",
      "src/api/routes/__tests__/session-comments.test.ts",
      "src/api/routes/__tests__/skills.test.ts",
      // Explore: featured catalog, prompt privacy on public trends and remixes, anonymous public
      // skill reads, personal/team skill scopes, app detail/scopes/activity and the Connected
      // read model. Here because `Worker suites` skips `api` and `agent` wholesale.
      "src/api/routes/explore-featured.test.ts",
      "src/api/routes/explore-featured.db.test.ts",
      "src/api/routes/gallery-clone.db.test.ts",
      "src/api/routes/__tests__/skills-public-read.test.ts",
      "src/api/routes/__tests__/skills-cover.test.ts",
      "src/api/__tests__/server-route-skills-entries.test.ts",
      "src/agent/__tests__/skill-bindings.user-scope.test.ts",
      "src/api/routes/__tests__/apps-catalog-detail.test.ts",
      "src/api/routes/__tests__/apps-scopes.db.test.ts",
      "src/api/routes/__tests__/connected.db.test.ts",
      "src/apps/__tests__/app-chat-access.scopes.test.ts",
      // The agent's project-file tools act for the turn's author only while they
      // belong to the chat's team; these drive the real proxy and broker against Postgres.
      "src/sandbox/proxy/__tests__/project-files-compensate.test.ts",
      "src/tools/__tests__/mcp-project-files-client-mutations.test.ts",
      // Same-team viewers and uninvited teammates cannot delete, reset or roll back a project chat.
      "src/api/middleware/require-owner.teammate.test.ts",
      // ...while they keep reading its questions, checkpoints, imports, artifacts and preview status.
      "src/api/routes/__tests__/viewer-read-routes.db.test.ts",
      "src/api/routes/__tests__/files-public-metadata.db.test.ts",
      // A restore that finds a newer Drive file at its path refreshes that path into Files.
      "src/api/routes/__tests__/files-restore-drive-race.db.test.ts",
      // Two Files text saves racing on a Drive project: the loser never writes the Drive.
      "src/api/routes/__tests__/files-text-save-race.db.test.ts",
      // Visual-editor conditional saves racing each other, Files saves and another chat's agent.
      "src/api/routes/__tests__/agent-cwd-concurrency.db.test.ts",
      // The conditional save's own steps, its If-Match parser and the host-tree replace it
      // makes. Fakes, no database — here because `Worker suites` skips `agent` and `api`.
      "src/api/routes/__tests__/agent-cwd-conditional-write.test.ts",
      "src/api/routes/__tests__/agent-cwd-write-precondition.test.ts",
      "src/agent/__tests__/directory-fd-replace-if-bound.test.ts",
      // Files delete and its retry: a repeated delete answers with the original receipt
      // and never unlinks a newer file at the old path. Fakes, no database — here
      // because `Worker suites` skips `api` wholesale.
      "src/api/routes/__tests__/files.test.ts",
      "src/api/routes/__tests__/files-mutation-handlers.test.ts",
      // A sync batch sharing one timestamp lists in full across Files pages, and
      // a page can be up to 1,000 rows.
      "src/api/routes/__tests__/files-list-pagination.db.test.ts",
      "src/api/routes/__tests__/project-video-writes.test.ts",
      "src/api/routes/__tests__/session-project.db.test.ts",
      // A skip that refunded the run a claim counted, fused with the skip itself
      // in one transaction: decrement floor, reopening a `max_runs`-completed
      // schedule, a one-off past its slot, a paused row, and run-now counting
      // nothing. Real PostgreSQL, because the atomicity is the contract. It sat
      // in `UNCLAIMED_DB_TEST_DEBT`, where `describe.skipIf(!DB_AVAILABLE)`
      // reported green having asserted nothing; the PR cites these as its proof,
      // so they have to run somewhere.
      "src/scheduling/__tests__/scheduling-service.test.ts",
      // A scheduled run settled by a route refusal or orphan recovery shows the
      // reason its own turn recorded, never an earlier turn's, in schedule history.
      "src/queue/__tests__/agent-crash-terminal-transition.db.test.ts",
      // An open chat, project or Video Studio event stream closes once its viewer loses
      // access (member or collaborator removed, project made private, session revoked),
      // and stays open while access holds or the re-check itself fails.
      "src/api/__tests__/sse-access-revalidation.test.ts",
      "src/api/__tests__/sse-access-revalidation.db.test.ts",
      // The session cookie alone starts a chat (Marketplace SSO and social sign-in
      // leave no Bearer token), and a cross-site cookie write is still refused.
      "src/api/__tests__/tasks-create-auth-server.db.test.ts",
      "src/api/routes/__tests__/agent-events-sse.test.ts",
      "src/api/routes/__tests__/project-events-sse.test.ts",
      // A chat chat's creator keeps it only through a current project role (an inbox chat stays
      // theirs), so a removed member loses their old chats and a viewer cannot run one.
      "src/projects/task-access.test.ts",
      "src/api/middleware/require-owner.editor.test.ts",
      "src/api/middleware/__tests__/viewer-agent-access.test.ts",
      // An older (legacy) generation follows its project's access like a chat:
      // export, file usage and run comments refuse a teammate with no role on a
      // private project; a video comment's text is its author's (or an admin's) to edit.
      "src/api/routes/__tests__/export.test.ts",
      "src/api/routes/__tests__/file-usage.test.ts",
      "src/api/__tests__/comments.test.ts",
      "src/api/routes/__tests__/video-comments.test.ts",
      // Every chat list the Recents and "my chats" views ask for carries the viewer predicate.
      "src/api/routes/__tests__/tasks-list.test.ts",
      "src/db/migrations/315-tasks-status-on-hold.test.ts",
      "src/queue/__tests__/video-usage-recording.db.test.ts",
      "src/scheduler/__tests__/schedule-project-access.db.test.ts",
      // Scheduled-run routes follow project access: a teammate outside a private
      // project cannot list, read, rewrite, or fire its schedules.
      "src/api/routes/__tests__/scheduled-runs-access.db.test.ts",
      // The same rule on the routes and the in-chat schedule tools, and the
      // creator can always pause or delete their own schedule. Fake pool, no
      // database — `Worker suites` skips `api` and `agent` wholesale.
      "src/api/routes/__tests__/scheduled-runs-access.test.ts",
      "src/api/routes/__tests__/scheduled-runs.test.ts",
      "src/agent/capabilities/__tests__/schedule-tool-access.test.ts",
      "src/agent/capabilities/__tests__/schedule-tool.test.ts",
      "src/db/migrations/254-video-jobs-canonical-project.test.ts",
      "src/db/migrations/271-users-phone.test.ts",
      "src/db/migrations/273-oauth-identities.test.ts",
      // The project VM: its Drive-state migration, the per-project lease and
      // lifecycle lock, and turn runtime acquisition against real PostgreSQL.
      "src/db/migrations/303-project-drive-state.test.ts",
      "src/db/migrations/304-project-drive-state-mirror.test.ts",
      "src/queue/__tests__/project-vm-lifecycle-lock.db.test.ts",
      // A running turn's broker-observed spend, read per turn from the unreconciled
      // sandbox_llm_usage rows that bound it at the payer's remaining balance.
      "src/queue/__tests__/turn-spend-meter.db.test.ts",
      "src/api/__tests__/sandbox-broker-deps.test.ts",
      "src/project-files/__tests__/canonical-project-workspace-write.db.test.ts",
      // The project Drive's Files mirror and its add-only bootstrap write the
      // same canonical project rows against real PostgreSQL.
      "src/project-files/__tests__/drive-mirror-files-store.db.test.ts",
      "src/project-files/__tests__/drive-write-through-expected.db.test.ts",
      "src/project-files/__tests__/drive-folder-and-move.db.test.ts",
      // One exact project path to its rows: indexed candidates, the same answer as a full scan.
      "src/project-files/__tests__/find-live-project-files-at-path.db.test.ts",
      "src/video-studio/__tests__/export-files-sync-drive.db.test.ts",
      // The agent's folder actions check access and guards before the Drive.
      "src/sandbox/proxy/__tests__/project-files-folder-drive-order.db.test.ts",
      // A folder delete and its exact undo, including a restore that fails midway on the Drive.
      "src/project-files/__tests__/project-folder-tree.db.test.ts",
      // The agent's moves and deletes survive the next full workspace scan, and Files matches the tree.
      "src/project-files/__tests__/agent-organize-workspace-sync.db.test.ts",
      // A move, rename or new folder on a name already taken answers in words, never the raw unique-index error.
      "src/project-files/__tests__/agent-organize-name-taken.db.test.ts",
      // The agent's file delete of a Files copy the Drive no longer matches (gone or ignored).
      "src/sandbox/proxy/__tests__/project-files-drive-delete-stale.db.test.ts",
      "src/video-studio/__tests__/canonical-generation-completion.db.test.ts",
      // A sandboxed video call answers before Cloudflare's 100 s cut; calling again with the named job collects it, never a second paid one.
      "src/video-studio/__tests__/canonical-video-still-generating.db.test.ts",
      // Agent tools act as the person who sent the turn, not the chat's creator:
      // project files through the real broker and schedules, on PostgreSQL.
      "src/agent/__tests__/turn-author-actor.db.test.ts",
      // Its startup half: no PUBLIC_APP_URL leaves the tool off with one warning.
      // No database, but it sits under `src/api`, which Worker suites excludes.
      "src/api/__tests__/trends-submit-server-wiring.test.ts",
      // What the project chats tools tell the agent about those limits before it
      // hits them. No database, but under `src/agent`, which Worker suites
      // excludes, so without this claim it ran in no lane.
      "src/agent/capabilities/__tests__/project-chats-tool.test.ts",
      "src/db/migrations/344-project-chat-held-posts.test.ts",
      // Migration tests that prove behaviour rather than schema shape, against real
      // PostgreSQL: legacy-row backfills and remaps, one bill per generation or
      // message attempt, the rollout triggers that refuse Files writes, down paths
      // that keep an installed seed or refuse to roll back a live account deletion,
      // the follower triggers that keep an explicit Unfollow, the event-type CHECK
      // equal to `AgentEventType`, and partial indexes still matching (and chosen
      // for) the queries they exist for. They sat in `UNCLAIMED_DB_TEST_DEBT` and
      // their database halves skipped everywhere.
      "src/db/migrations/094-v2-task-comments-file-usage.test.ts",
      "src/db/migrations/147-video-studio-workspace-app.test.ts",
      "src/db/migrations/176-usage-records-generation-idempotency.test.ts",
      "src/db/migrations/195-project-workspace-rollout-enabled-fence.test.ts",
      "src/db/migrations/206-cursor-jwt-issuer-lifecycle.test.ts",
      "src/db/migrations/207-usage-records-token-attempt-idempotency.test.ts",
      "src/db/migrations/218-task-notification-followers.test.ts",
      "src/db/migrations/231-task-list-message-preview-index.test.ts",
      "src/db/migrations/244-remove-provider-cleanup-failure-state.test.ts",
      "src/db/migrations/248-sandbox-llm-usage.test.ts",
      // Previously unclaimed database contracts for transaction helpers,
      // project-file recovery, checkpoint retention and the schema snapshot.
      "src/__tests__/prod-incident-repro.db.test.ts",
      "src/__tests__/with-tx.test.ts",
      "src/db/__tests__/schema-snapshot.test.ts",
      "src/project-files/__tests__/agent-organize-restore-folder-revival.db.test.ts",
      "src/project-files/__tests__/agent-organize-rollout-fence-admission.db.test.ts",
      "src/project-files/__tests__/agent-project-file-search.db.test.ts",
      "src/storage/__tests__/checkpoint-retention-rule.db.test.ts",
    ],
  },
  {
    // Bulk file archive (POST /projects/:id/files/archive). Both files sit under
    // `src/api/routes/__tests__`, which the Worker suites lane excludes wholesale
    // (`excluded_areas='agent api'`), so without this entry neither would run in
    // any lane — the #1864 failure mode this manifest exists to prevent.
    //
    // The `.db.test.ts` is the reason the lane needs a database: a fake pool can
    // show which statement the handler issues but not that `WITH RECURSIVE
    // folder_paths` actually reaches a grandchild folder's files, and a walk that
    // stopped at depth one would look identical under a mock. The unit file rides
    // along rather than starting a second lane: same directory, same trigger
    // paths, and it needs no database of its own.
    id: "files-archive-db",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "files_archive_db",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/files-archive.db.test.ts", "src/api/routes/__tests__/files-archive.test.ts"],
  },
  {
    // The request-boundary middleware. `Worker suites` excludes the whole `api`
    // area because its remaining unclaimed files are red, pollute shared process
    // state, bind fixed ports, or require unavailable CLIs/credentials, and none of the
    // dedicated api steps names this directory, so these files ran in no lane
    // at all — the #1864 failure mode this manifest exists to prevent. That
    // left the request boundary's own guards unexecuted while every suite
    // reported green, including the one asserting a route cannot lose its
    // Sentry wrapper. Measured locally: 193 pass, 0 fail, ~3s across 13 files.
    //
    // Listed file by file rather than globbed, for two reasons the contract
    // test enforces. A glob would have to appear verbatim in the trigger paths,
    // and it would also pull in `session-refresh.db.test.ts`, which turns this
    // into a database-backed suite needing `REQUIRE_DB`. That file has never
    // executed anywhere and is not verified, so it stays out until a DB lane
    // adopts it deliberately — one named gap is better than an unproven test
    // inside a required check.
    //
    // `require-owner.viewer.test.ts` and `require-owner.editor.test.ts` sit in
    // `api/middleware/` itself and need a database, so the canonical-project-db
    // suite claims them.
    //
    // A governed family cannot cover this instead — `GovernedTestFamily.filename`
    // matches a basename, and these basenames are `auth`, `cors`,
    // `error-handler`, none of which contains `middleware`.
    //
    // `src/api/__tests__/read-json-body.test.ts` sits one directory up but is the
    // same request boundary: it pins the JSON content-type requirement that keeps
    // a cookie-authenticated write off the simple-request path, which is what the
    // cross-site guard beside it relies on. `Worker suites` excludes the whole
    // `api` area, so it too would run in no lane; it is listed here rather than
    // left to a second one-file suite. The anonymous write routes that cap their
    // bodies through that reader (guest comments, waitlist) prove the cap here
    // for the same reason.
    //
    // `src/api/__tests__/pre-auth-mutation-rate-limit.test.ts` is the same
    // boundary too: the write limit that runs before auth, per signed-in person
    // for a credentialed write and per IP for login, signup and anonymous
    // writes. It sat one directory up with nothing claiming it, so the only
    // proof that login and signup stay per IP ran in no lane. No database: an
    // in-memory Redis drives the real limiter. `src/api/__tests__/rate-limit.test.ts`
    // pins that limiter itself, including the uncharged `peek` each session
    // bucket is read with before the room is charged; it too ran in no lane.
    id: "api-middleware",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "api_middleware",
    runner: "linux-pool",
    patterns: [
      "src/api/__tests__/read-json-body.test.ts",
      // Descriptor-bound file reads, walks and copies behind the Files and artifact routes and
      // Duplicate (no-follow, single-link, depth bound, short writes). No database.
      "src/api/lib/__tests__/descriptor-bound-file.test.ts",
      "src/api/__tests__/pre-auth-mutation-rate-limit.test.ts",
      "src/api/__tests__/rate-limit.test.ts",
      // The team-invite routes moved out of server.ts: their paths, auth wrapping and 404s.
      "src/api/__tests__/server-invite-handlers.test.ts",
      "src/api/routes/__tests__/guest-comments-bounds.test.ts",
      "src/api/routes/__tests__/auth-me-video-studio.test.ts",
      "src/api/middleware/__tests__/auth.test.ts",
      // (The manual-compaction quota gate, agent-compact-policy.test.ts, runs in
      // joined-team-db: its trigger covers everything the test loads.)
      "src/api/middleware/__tests__/cors.test.ts",
      "src/api/middleware/__tests__/cross-site-write-guard.test.ts",
      "src/api/middleware/__tests__/project-access.test.ts",
      "src/api/middleware/__tests__/session-refresh.test.ts",
      // The daily-activity throttle and its skip rules, over a fake pool. No database.
      "src/api/middleware/__tests__/user-activity.test.ts",
      "src/api/middleware/__tests__/video-project-access.test.ts",
      // The one `Range` header parser every stored-media route answers with,
      // including the suffix form `bytes=-N` a video element sends for a
      // trailing `moov` atom. `src/api/lib/__tests__` is excluded from the
      // Worker suites lane, so without this entry it ran nowhere. No database.
      "src/api/lib/__tests__/http-range.test.ts",
      // The project-file stream route answering that suffix form end to end
      // through its handler. Same exclusion, no database.
      "src/api/routes/__tests__/files-stream-head.test.ts",
      // The approved prototype's four scenarios through the start route (#4715): the real
      // harness, playbook catalog and rules with a scripted model; a provider failure opens
      // a Ready plan carrying the reason, builds nothing and is recorded. No database: a fake pool.
      "src/api/routes/__tests__/brief-planner-scenarios.test.ts",
      "src/auth/__tests__/require-real-admin.test.ts",
      // Every other `src/api` file that needs no database and passes here (issue #1854
      // sweep): measured in this lane's own shape (one bun process with the files above,
      // measured on Bun 1.3.9 and 1.3.11, scrubbed env, umask 077, read-only /tmp, REDIS_URL set as
      // the job sets it), 1492 pass, 0 fail across 154 files in ~20s locally. They ran in no lane
      // because `Worker suites` excludes the whole area. The `src/api/**` trigger path
      // starts this step when any of them or the code beside them changes; a change only
      // outside `src/api` does not, which is the price of keeping the step path-triggered
      // on a shared runner pool (#4317).
      // The `src/api` files left out run in their own database suites instead
      // (`runtime-runner` in runtime-db; `imports`, `tasks-delete.db`, `agent-comments`,
      // `comments-send-as-message`, `agent-message` in canonical-project-db;
      // `gallery-review.db` in gallery-publish-db).
      "src/api/__tests__/actor-payload.test.ts",
      "src/api/__tests__/agent-audio-transcription-server.test.ts",
      "src/api/__tests__/agent-cwd-server.test.ts",
      "src/api/__tests__/artifact-access-server.test.ts",
      "src/api/__tests__/artifact-authz-server.test.ts",
      "src/api/__tests__/flow-pipelines.test.ts",
      "src/api/__tests__/flow-roles.test.ts",
      "src/api/__tests__/forum.test.ts",
      "src/api/__tests__/gallery-submission-routes-server.test.ts",
      "src/api/__tests__/idempotency.test.ts",
      "src/api/__tests__/malformed-request-url.test.ts",
      "src/api/__tests__/messages.test.ts",
      "src/api/__tests__/product-conversion-retention.test.ts",
      "src/api/__tests__/retention-service.test.ts",
      "src/api/__tests__/server-agent-artifact-handlers.test.ts",
      "src/api/__tests__/task-read-receipt-rate-limit.test.ts",
      "src/api/__tests__/upload-mutation-rate-limit.test.ts",
      "src/api/__tests__/user-profiles-server.test.ts",
      "src/api/__tests__/user-sse-connection-registry.test.ts",
      "src/api/__tests__/video-clip-sequence.test.ts",
      "src/api/authenticated-upload-chunk-admission.test.ts",
      "src/api/lib/__tests__/agent-activity-stats.test.ts",
      "src/api/lib/__tests__/agent-message-attachments.test.ts",
      "src/api/lib/__tests__/agent-message-retry.test.ts",
      "src/api/lib/__tests__/app-runtime-session-vm.test.ts",
      "src/api/lib/__tests__/login-lockout.test.ts",
      "src/api/lib/__tests__/standing-turn-selection.test.ts",
      "src/api/lib/__tests__/workspace-chat-attachment-projection.test.ts",
      "src/api/lib/gallery-admin-media-edit.test.ts",
      "src/api/lib/gallery-categories.test.ts",
      "src/api/lib/gallery-public-eligibility.test.ts",
      "src/api/middleware/legacy-task-route-guard.test.ts",
      "src/api/routes/__tests__/agent-cwd-page-shares.test.ts",
      "src/api/routes/__tests__/agent-cwd-paths.test.ts",
      "src/api/routes/__tests__/agent-cwd-platform-path-policy.test.ts",
      "src/api/routes/__tests__/agent-dev-server-project-preview.test.ts",
      "src/api/routes/__tests__/agent-file-usage.test.ts",
      "src/api/routes/__tests__/agent-message-admission.test.ts",
      "src/api/routes/__tests__/agent-message-apps.test.ts",
      "src/api/routes/__tests__/agent-message-follow-up.test.ts",
      "src/api/routes/__tests__/agent-message-skills.test.ts",
      "src/api/routes/__tests__/agent-session-presentation-export.mount.test.ts",
      "src/api/routes/__tests__/agent-session-presentation-export.test.ts",
      "src/api/routes/__tests__/account-deletion.test.ts",
      "src/api/routes/__tests__/apps-logos.test.ts",
      "src/api/routes/__tests__/auth-login-verification.test.ts",
      "src/api/routes/__tests__/auth-password-reset.test.ts",
      "src/api/routes/__tests__/browser-stream-ws.test.ts",
      "src/api/routes/__tests__/browser.test.ts",
      "src/api/routes/__tests__/consistency-assets.test.ts",
      "src/api/routes/__tests__/consistency-facts.test.ts",
      "src/api/routes/__tests__/agent-message-feedback.test.ts",
      "src/api/routes/__tests__/content-reports.test.ts",
      "src/api/routes/__tests__/design-md-drive-write.test.ts",
      "src/api/routes/__tests__/files-staged-chat-attachment.test.ts",
      "src/api/routes/__tests__/gallery-drive-import.test.ts",
      "src/api/routes/__tests__/gallery-wiring-trends-submit.test.ts",
      "src/api/routes/__tests__/import-upload-lock.test.ts",
      "src/api/routes/__tests__/invites-atomic.test.ts",
      "src/api/routes/__tests__/keychain-browser-logins.test.ts",
      "src/api/routes/__tests__/links.test.ts",
      "src/api/routes/__tests__/memory.test.ts",
      "src/api/routes/__tests__/messages.test.ts",
      "src/api/routes/__tests__/og.mount.test.ts",
      "src/api/routes/__tests__/og.test.ts",
      "src/api/routes/__tests__/project-favorites.mount.test.ts",
      "src/api/routes/__tests__/project-file-semantics.test.ts",
      "src/api/routes/__tests__/projects.test.ts",
      "src/api/routes/__tests__/provider-subscription-accounts.mount.test.ts",
      "src/api/routes/__tests__/push-subscriptions.test.ts",
      "src/api/routes/__tests__/push-wiring.test.ts",
      "src/api/routes/__tests__/runtime-preview-html.test.ts",
      "src/api/routes/__tests__/sidebar-navigation.mount.test.ts",
      "src/api/routes/__tests__/site-platform-access.mount.test.ts",
      "src/api/routes/__tests__/site-platform-access.test.ts",
      "src/api/routes/__tests__/sites-helpers-search-indexing.test.ts",
      "src/api/routes/__tests__/sites-helpers-site-management.test.ts",
      "src/api/routes/__tests__/sites-helpers-source-path.test.ts",
      "src/api/routes/__tests__/task-archive.test.ts",
      "src/api/routes/__tests__/task-delete-runtime-lifecycle.test.ts",
      "src/api/routes/__tests__/task-notes.test.ts",
      "src/api/routes/__tests__/task-notification-followers.test.ts",
      "src/api/routes/__tests__/task-pins.test.ts",
      "src/api/routes/__tests__/task-preview-backfill-drive.test.ts",
      "src/api/routes/__tests__/task-preview-backfill.test.ts",
      "src/api/routes/__tests__/task-preview-failure-reason.test.ts",
      "src/api/routes/__tests__/task-read-receipts.test.ts",
      "src/api/routes/__tests__/tasks-create.test.ts",
      "src/api/routes/__tests__/tasks-validate-create.test.ts",
      "src/api/routes/__tests__/team-logo.test.ts",
      "src/api/routes/__tests__/upload-chunk-routes.mount.test.ts",
      "src/api/routes/__tests__/user-blocks.test.ts",
      "src/api/routes/__tests__/vercel-app-task-lock.test.ts",
      "src/api/routes/__tests__/video-studio.mount.test.ts",
      "src/api/routes/__tests__/workspace-rollout-mutation-fence.test.ts",
      "src/api/routes/connect-routes.test.ts",
      "src/api/routes/gallery-cover-rerun.test.ts",
      "src/api/routes/gallery-detect.test.ts",
      "src/api/routes/gallery-list-query.test.ts",
      "src/api/routes/gallery-submissions.test.ts",
      "src/api/routes/gallery-upload.test.ts",
      "src/api/routes/gallery-workspace-import.test.ts",
      "src/api/routes/memory-transfer.test.ts",
      "src/api/routes/teammate-task.test.ts",
      "src/api/routes/user-events-sse.test.ts",
      "src/api/server-route-account-safety-entries.test.ts",
      "src/api/server-route-connect-entries.test.ts",
      // The brand the planner finds (AWE-244): the saved brand that keeps the
      // website question away, the lookup that gives nothing usable, the
      // confirmation that writes the team's brand once, and the lookup that
      // never blocks the next question or the build. Same lane as the planner
      // routes above: `src/api` and `src/agent` are both excluded from the
      // Worker suites lane. No database: a fake pool, a fake planner and an
      // injected lookup, so no crawl and no browser.
      "src/api/routes/__tests__/brief-planner-brand.test.ts",
      "src/agent/brief-planner/__tests__/brand-lookup.test.ts",
      // The team's saved brand: the logo of a saved brand is shown only when
      // it is this team's own Studio asset.
      "src/agent/brief-planner/__tests__/team-brand.test.ts",
      // The brand lifecycle: the background lookup, the cap on concurrent
      // crawls, and the confirmation that keeps the brand a team has.
      "src/agent/brief-planner/__tests__/brand-service.test.ts",
      // The brand logo route: stored and served with the type the bytes have,
      // and a guess at the version gets nothing.
      "src/api/routes/__tests__/brand-logo.test.ts",
    ],
  },
  {
    // The fail-closed sandbox CSP on every response that serves user-, agent-,
    // import- or tenant-controlled bytes on Studio's origin: only PDF is exempt,
    // comma-joined types are refused at upload, and the runtime preview
    // sandboxes every tenant response. Both files live under
    // `src/api/routes/__tests__`, which the Worker suites lane excludes, so
    // without this entry they run in no lane. No database.
    id: "sandbox-csp",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "sandbox_csp",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/sandbox-csp.test.ts", ],
  },
  {
    // Forum write authorization: only a post's or comment's author (or an
    // admin) may edit, delete or attach files to it. The file lives under
    // `src/api/routes/__tests__`, which the Worker suites lane excludes, so
    // without this entry it runs in no lane. No database.
    id: "forum-routes",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "forum_routes",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/forum.test.ts"],
  },
  {
    // Custom MCP apps: adding one, its OAuth discovery and sign-in chain, the
    // pinned public fetch they share, which turns mount it with whose bearer,
    // and that bearer's transcript mask. Every file lives under an area the
    // Worker suites lane excludes (`src/api`, `src/agent`), so without this
    // entry none of them ran in any lane — a stale route-test stub stayed
    // green on CI while failing locally. No database.
    id: "custom-mcp-routes",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "custom_mcp_routes",
    runner: "linux-pool",
    patterns: [
      "src/api/routes/__tests__/apps-connections.test.ts",
      "src/api/routes/__tests__/custom-mcp-oauth-routes.test.ts",
      "src/api/routes/__tests__/mcp-custom-servers.test.ts",
      "src/api/routes/__tests__/mcp-installation-ops.test.ts",
      "src/api/routes/__tests__/mcp-status.test.ts",
      "src/api/routes/__tests__/mcp.test.ts",
      "src/agent/__tests__/custom-mcp-oauth.test.ts",
      "src/agent/__tests__/pinned-public-fetch.test.ts",
      "src/agent/__tests__/mcp-bindings.test.ts",
      "src/agent/__tests__/mcp-remote-probe.test.ts",
      "src/agent/__tests__/loop-keychain.test.ts",
      "src/agent/capabilities/__tests__/suggest-custom-app.test.ts",
    ],
  },
  {
    // Personal provider subscription routes: masking, risk acknowledgement,
    // device sign-in, custom proxies, and the `team_provider_blocked` refusal
    // that keeps a team-blocked provider's credential out of storage, plus the
    // team model allowlist that refusal reads. Both files live under areas the
    // Worker suites lane excludes (`src/api`, `src/agent`). The allowlist test
    // also runs in lint.yml's capability projection step, but that step is a
    // catalog drift check; this entry keeps the credential gate's own test in
    // the lane that owns the gate. No database.
    id: "provider-subscription-routes",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "provider_subscription_routes",
    runner: "linux-pool",
    patterns: [
      "src/api/routes/__tests__/provider-subscription-accounts.test.ts",
      "src/agent/model-capabilities/__tests__/team-model-allowlist.test.ts",
    ],
  },
  {
    // Custom-domain Add/Verify/Remove (Cloudflare registration, TXT ownership
    // proof, the retry answer when DNS does not reply in time) and account
    // deletion's Cloudflare cleanup, which reads the same ownership proof. All
    // three files live under `src/api`, which the Worker suites lane excludes,
    // so without this entry they run in no lane. No database.
    id: "custom-domains",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "custom_domains",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/sites-helpers-custom-domain-txt.test.ts"],
  },
  {
    // OG link previews: which local render a session file is shot from, and
    // the one internal prefix that render may load through the browser egress
    // guard. It lives under `src/api`, which the Worker suites lane excludes,
    // so without this entry it runs in no lane. No database. (The gallery
    // route suite needs PostgreSQL and runs in `gallery-publish-db`.)
    id: "gallery-screenshot-routes",
    workflow: "tests.yml",
    job: "tests-backend",
    triggerFilter: "gallery_screenshot_routes",
    runner: "linux-pool",
    patterns: ["src/api/routes/__tests__/og-screenshot.test.ts"],
  },
  {
    // Real-Chromium proof of the browser egress guard: iframes, hostnames,
    // script navigations, WebSockets, SharedWorker and Worker sockets, and
    // redirect hops against loopback fixtures, plus the Trends/OG screenshot
    // and URL-import product paths. Other files in the `tools` area replace
    // `playwright-core` with a process-wide `mock.module`, so this file is
    // opt-in (`RUN_E2E=1`) and needs its own bun process. No database.
    // The served-page file proves a confined OG/Trends capture still gets the
    // real page after Studio sends a person's top-level visit to the share page.
    // The browse-proxy file proves the browse broker's Chromium, launched with
    // its resolver rules, still reaches its own egress proxy.
    id: "browser-egress-e2e",
    workflow: "tests.yml",
    job: "tests-worker",
    triggerFilter: "browser_egress_e2e",
    runner: "linux-pool",
    patterns: [
      "src/tools/browser/__tests__/egress-guard.e2e.test.ts",
      "src/tools/browser/__tests__/artifact-disk-server.e2e.test.ts",
      "src/tools/__tests__/page-screenshot-served-page.e2e.test.ts",
      "src/sandbox/__tests__/browse-proxy.e2e.test.ts",
    ],
  },
  {
    // Renders real gallery covers in Chromium: ~122 s on the runner, and only the
    // cover composition code can change its result.
    id: "gallery-cover-visual",
    workflow: "tests.yml",
    job: "tests-worker",
    triggerFilter: "gallery_cover_visual",
    runner: "linux-pool",
    patterns: ["src/gallery-covers/composition.visual.test.ts"],
  },
  {
    // The deletion fix at the shipped 1 GiB page: ~1.2 GB of disk writes, ~58 s. Part of
    // the `*bridge*` governed family, so the settlement-bridge suite carves it out and
    // this suite claims it.
    id: "file-bridge-real-volume",
    workflow: "tests.yml",
    job: "tests-worker",
    triggerFilter: "file_bridge_real_volume",
    runner: "linux-pool",
    patterns: ["src/sandbox/__tests__/file-bridge-real-volume.test.ts"],
  },
  {
    // Pure contracts for maintained worker scripts. These live outside src/,
    // so the ordinary Worker area sweep never discovers them.
    id: "worker-scripts",
    workflow: "tests.yml",
    job: "tests-worker",
    triggerFilter: "worker_scripts",
    runner: "linux-pool",
    patterns: ["scripts/__tests__/create-admin.test.ts"],
  },
  {
    // Open-source Wave 1 rows (the editions guide): every new test under
    // `src/agent/**` or `src/api/**` is named `*.oss.test.ts`, because the
    // Worker suites lane excludes both areas and no row edits this manifest
    // again. The family glob claims them all, whichever area they live in;
    // `.db.test` members get the job's PostgreSQL here.
    id: "oss-wave1",
    workflow: "tests.yml",
    job: "tests-db-b",
    triggerFilter: "oss_wave1",
    runner: "linux-pool",
    patterns: ["src/**/*.oss.test.ts"],
  },
];

export function findCiTestSuite(id: string): CiTestSuite {
  const suite = CI_TEST_SUITES.find((candidate) => candidate.id === id);
  if (!suite) {
    throw new Error(`Unknown CI test suite "${id}"; known suites: ${CI_TEST_SUITES.map((s) => s.id).join(", ")}`);
  }
  return suite;
}

export interface ResolvedCiTestSuite {
  readonly suite: CiTestSuite;
  readonly testPaths: readonly string[];
  /** Patterns that matched nothing — always an error, never an empty run. */
  readonly emptyPatterns: readonly string[];
}

/**
 * Expand a suite's patterns against the worker tree.
 *
 * `workerRoot` is a parameter so the guard can resolve suites from the test's
 * own checkout instead of the process working directory.
 */
export function resolveCiTestSuite(suite: CiTestSuite, workerRoot: string): ResolvedCiTestSuite {
  const testPaths = new Set<string>();
  const emptyPatterns: string[] = [];
  for (const pattern of suite.patterns) {
    const matches = [...new Bun.Glob(pattern).scanSync({ cwd: workerRoot, onlyFiles: true })];
    if (matches.length === 0) emptyPatterns.push(pattern);
    for (const match of matches) testPaths.add(match);
  }
  for (const carvedOut of suite.except ?? []) testPaths.delete(carvedOut);
  return { suite, testPaths: [...testPaths].sort(), emptyPatterns };
}

/**
 * Directories that can never hold governed worker tests: dependencies and
 * generated output. Everything else is scanned, so a governed test added in a
 * new top-level directory is detected instead of silently ungoverned.
 */
const WORKER_TREE_EXCLUDED_DIRS = new Set(["node_modules", ".git", "artifacts"]);

/** Every `*.test.ts` under the worker tree, in suite-path form. */
export function workerTestFiles(workerRoot: string): string[] {
  const files = new Set<string>();
  for (const entry of readdirSync(workerRoot, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      files.add(entry.name);
      continue;
    }
    if (!entry.isDirectory() || WORKER_TREE_EXCLUDED_DIRS.has(entry.name)) continue;
    for (const match of new Bun.Glob("**/*.test.ts").scanSync({
      cwd: join(workerRoot, entry.name),
      onlyFiles: true,
    })) {
      files.add(`${entry.name}/${match}`);
    }
  }
  return [...files].sort();
}

/** Every test file whose imported test setup makes its cases database-gated. */
export function dbGatedTestFiles(workerRoot: string): string[] {
  const setupPath = resolve(workerRoot, "src/__tests__/setup.ts");
  return workerTestFiles(workerRoot).filter((testPath) => {
    const source = readFileSync(join(workerRoot, testPath), "utf8");
    const sourceFile = ts.createSourceFile(testPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    return sourceFile.statements.some((statement) => {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) return false;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) return false;
      const importsGate = bindings.elements.some(
        (element) => (element.propertyName?.text ?? element.name.text) === "isDbReachable",
      );
      if (!importsGate) return false;
      const specifier = statement.moduleSpecifier.text;
      const importedPath = specifier.startsWith("@/")
        ? resolve(workerRoot, "src", specifier.slice(2))
        : resolve(dirname(join(workerRoot, testPath)), specifier);
      return importedPath === setupPath;
    });
  });
}

/**
 * Known debt: DB-gated files no database lane runs. It is empty; a new gated
 * file must be claimed by a lane rather than added here.
 */
export const UNCLAIMED_DB_TEST_DEBT: readonly string[] = [];

/** The current debt count; future changes may reduce but never raise it. */
export const UNCLAIMED_DB_TEST_DEBT_CEILING = 0;

export function governedFamilyFor(testPath: string): GovernedTestFamily | undefined {
  const name = basename(testPath);
  return GOVERNED_TEST_FAMILIES.find((family) => family.filename.test(name));
}

/** Every test file some suite claims, one per line (the Worker suites sweep skips these). */
export function claimedTestPaths(workerRoot: string): string[] {
  return [...new Set(CI_TEST_SUITES.flatMap((suite) => resolveCiTestSuite(suite, workerRoot).testPaths))].sort();
}

async function main(): Promise<void> {
  const id = process.argv[2];
  if (!id) throw new Error("Usage: bun scripts/ci-test-suites.ts <suite-id> | --claimed");
  if (id === "--claimed") {
    console.log(claimedTestPaths(process.cwd()).join("\n"));
    return;
  }
  const resolved = resolveCiTestSuite(findCiTestSuite(id), process.cwd());
  if (resolved.emptyPatterns.length > 0) {
    throw new Error(
      `CI test suite "${id}" has patterns that match no file: ${resolved.emptyPatterns.join(", ")}. ` +
        "A pattern that matches nothing silently shrinks CI; fix the pattern or delete it.",
    );
  }
  if (resolved.testPaths.length === 0) throw new Error(`CI test suite "${id}" resolved to no test files`);
  console.log(resolved.testPaths.join("\n"));
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
